import { createHmac, timingSafeEqual } from "node:crypto";
import { createLogger } from "../logger.ts";

const log = createLogger("litemcp:events");

export const DEFAULT_EVENT_HISTORY = 500;
export const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
export const MAX_EVENT_SUBSCRIBERS = 100;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 300_000;

const TOPIC_RE = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const TOPIC_FILTER_RE = /^(\*|[a-z0-9][a-z0-9._:/-]{0,126}\*?)$/i;

export type WebhookProvider = "github" | "vercel" | "digitalocean";

export interface HubEvent {
  seq: number;
  ts: string;
  topic: string;
  source: string;
  payload: Record<string, unknown>;
}

export interface PublishEventInput {
  topic: string;
  source?: string | undefined;
  payload?: Record<string, unknown> | undefined;
}

export interface EventFilter {
  topic?: string | undefined;
  source?: string | undefined;
  match?: ((event: HubEvent) => boolean) | undefined;
}

export interface ListEventsOptions {
  topic?: string | undefined;
  source?: string | undefined;
  afterSeq?: number | undefined;
  limit?: number | undefined;
}

export interface WaitEventOptions extends EventFilter {
  afterSeq?: number | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface EventBusOptions {
  maxHistory?: number | undefined;
  maxSubscribers?: number | undefined;
}

export function isValidTopic(topic: string): boolean {
  return TOPIC_RE.test(topic);
}

export function isValidTopicFilter(pattern: string): boolean {
  return TOPIC_FILTER_RE.test(pattern);
}

/** Match a concrete topic against an exact name, "*", or trailing prefix wildcard "github.*". */
export function matchesTopic(topic: string, pattern: string | undefined): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return topic.startsWith(pattern.slice(0, -1));
  }
  return topic === pattern;
}

function matchesFilter(event: HubEvent, filter: EventFilter): boolean {
  if (!matchesTopic(event.topic, filter.topic)) return false;
  if (filter.source && event.source !== filter.source) return false;
  if (filter.match && !filter.match(event)) return false;
  return true;
}

interface SubscriberEntry {
  filter: EventFilter;
  listener: (event: HubEvent) => void;
}

/** Bounded in-memory event bus for the litemcp hub (SSE streams, waiters, and webhook bridges). */
export class EventBus {
  private readonly maxHistory: number;
  private readonly maxSubscribers: number;
  private readonly history: HubEvent[] = [];
  private readonly subscribers = new Set<SubscriberEntry>();
  private readonly shutdownControllers = new Set<AbortController>();
  private nextSeq = 1;
  private closed = false;

  constructor(options: EventBusOptions = {}) {
    this.maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_EVENT_HISTORY);
    this.maxSubscribers = Math.max(1, options.maxSubscribers ?? MAX_EVENT_SUBSCRIBERS);
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(input: PublishEventInput): HubEvent {
    const topic = input.topic.trim();
    if (!isValidTopic(topic)) {
      throw new Error(`Invalid event topic "${input.topic}"`);
    }
    const source = (input.source ?? "local").trim() || "local";
    const payload = input.payload ?? {};
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_EVENT_PAYLOAD_BYTES) {
      throw new Error(`Event payload exceeds ${MAX_EVENT_PAYLOAD_BYTES} bytes`);
    }

    const event: HubEvent = {
      seq: this.nextSeq++,
      ts: new Date().toISOString(),
      topic,
      source,
      payload,
    };

    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }

    for (const entry of [...this.subscribers]) {
      if (!matchesFilter(event, entry.filter)) continue;
      try {
        entry.listener(event);
      } catch (err) {
        log.warn("Event subscriber threw", {
          topic: event.topic,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return event;
  }

  list(options: ListEventsOptions = {}): HubEvent[] {
    const afterSeq = options.afterSeq ?? 0;
    const limit = Math.max(1, Math.min(this.maxHistory, options.limit ?? 100));
    const matched = this.history.filter(
      (event) =>
        event.seq > afterSeq &&
        matchesTopic(event.topic, options.topic) &&
        (!options.source || event.source === options.source),
    );
    return matched.slice(-limit);
  }

  subscribe(filter: EventFilter, listener: (event: HubEvent) => void): () => void {
    if (filter.topic && !isValidTopicFilter(filter.topic)) {
      throw new Error(`Invalid topic filter "${filter.topic}"`);
    }
    if (this.subscribers.size >= this.maxSubscribers) {
      throw new Error(`Maximum concurrent event subscribers (${this.maxSubscribers}) reached`);
    }
    const entry: SubscriberEntry = { filter, listener };
    this.subscribers.add(entry);
    return () => {
      this.subscribers.delete(entry);
    };
  }

  wait(options: WaitEventOptions = {}): Promise<HubEvent | null> {
    if (this.closed) return Promise.resolve(null);
    if (options.topic && !isValidTopicFilter(options.topic)) {
      return Promise.reject(new Error(`Invalid topic filter "${options.topic}"`));
    }

    const afterSeq = options.afterSeq ?? this.lastSeq;
    for (const existing of this.history) {
      if (existing.seq > afterSeq && matchesFilter(existing, options)) {
        return Promise.resolve(existing);
      }
    }

    const timeoutMs = Math.max(
      1,
      Math.min(MAX_WAIT_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const shutdownController = new AbortController();
    this.shutdownControllers.add(shutdownController);

    return new Promise<HubEvent | null>((resolve, reject) => {
      let settled = false;
      let unsubscribe = () => {};

      const cleanup = (): void => {
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener("abort", onAbort);
        shutdownController.signal.removeEventListener("abort", onAbort);
        this.shutdownControllers.delete(shutdownController);
      };

      const finish = (event: HubEvent | null): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(event);
      };

      const onAbort = (): void => finish(null);

      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();

      if (options.signal?.aborted) {
        finish(null);
        return;
      }

      try {
        unsubscribe = this.subscribe(options, (event) => {
          if (event.seq > afterSeq) {
            finish(event);
          }
        });
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });
      shutdownController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  close(): void {
    this.closed = true;
    for (const controller of this.shutdownControllers) {
      controller.abort();
    }
    this.shutdownControllers.clear();
    this.subscribers.clear();
  }
}

export interface WebhookSecrets {
  github?: string | undefined;
  vercel?: string | undefined;
  digitalocean?: string | undefined;
}

export function isWebhookProvider(value: string): value is WebhookProvider {
  return value === "github" || value === "vercel" || value === "digitalocean";
}

function timingSafeHexEqual(expectedHex: string, candidateRaw: string): boolean {
  const normalized = candidateRaw.trim().toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (normalized.length !== expected.length || !/^[0-9a-f]+$/.test(normalized)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(normalized, "utf8"));
}

/** Verify provider webhook HMAC signatures over raw request bytes. */
export function verifyWebhookSignature(
  provider: WebhookProvider,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
): boolean {
  const header = (name: string): string | undefined => {
    const val = headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : val;
  };

  switch (provider) {
    case "github": {
      const sig = header("x-hub-signature-256");
      if (!sig?.startsWith("sha256=")) return false;
      const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
      return timingSafeHexEqual(digest, sig.slice("sha256=".length));
    }
    case "vercel": {
      const sig = header("x-vercel-signature");
      if (!sig) return false;
      const candidate = sig.startsWith("sha1=") ? sig.slice("sha1=".length) : sig;
      const digest = createHmac("sha1", secret).update(rawBody).digest("hex");
      return timingSafeHexEqual(digest, candidate);
    }
    case "digitalocean": {
      const sig = header("x-do-signature") ?? header("x-hub-signature-256");
      if (!sig) return false;
      const candidate = sig.startsWith("sha256=") ? sig.slice("sha256=".length) : sig;
      const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
      return timingSafeHexEqual(digest, candidate);
    }
    default: {
      const exhaustive: never = provider;
      return exhaustive;
    }
  }
}

function sanitizeTopicSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

/** Normalize a verified webhook delivery into an EventBus publication. */
export function normalizeWebhookEvent(
  provider: WebhookProvider,
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): PublishEventInput {
  const header = (name: string): string | undefined => {
    const val = headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : val;
  };

  switch (provider) {
    case "github": {
      const eventName = sanitizeTopicSegment(header("x-github-event"), "event");
      const repoObj =
        typeof body.repository === "object" && body.repository !== null
          ? (body.repository as Record<string, unknown>)
          : undefined;
      return {
        topic: `github.${eventName}`,
        source: "webhook:github",
        payload: {
          delivery: header("x-github-delivery") ?? null,
          event: eventName,
          action: typeof body.action === "string" ? body.action : null,
          repo: typeof repoObj?.full_name === "string" ? repoObj.full_name : null,
          data: body,
        },
      };
    }
    case "vercel": {
      const eventType = sanitizeTopicSegment(
        typeof body.type === "string" ? body.type : undefined,
        "event",
      );
      return {
        topic: `vercel.${eventType}`,
        source: "webhook:vercel",
        payload: {
          id: typeof body.id === "string" ? body.id : null,
          type: eventType,
          data: body,
        },
      };
    }
    case "digitalocean": {
      const eventType = sanitizeTopicSegment(
        typeof body.event === "string"
          ? body.event
          : typeof body.type === "string"
            ? body.type
            : undefined,
        "event",
      );
      return {
        topic: `digitalocean.${eventType}`,
        source: "webhook:digitalocean",
        payload: {
          type: eventType,
          data: body,
        },
      };
    }
    default: {
      const exhaustive: never = provider;
      return exhaustive;
    }
  }
}

export interface RelayClientOptions {
  url: string;
  token?: string | undefined;
  bus: EventBus;
  minBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
}

export interface RelayClientHandle {
  close(): void;
}

/** Validate that a relay WebSocket URL uses wss:// (or loopback ws:// for local development). */
export function assertSafeRelayUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol === "wss:") return parsed;
  if (parsed.protocol === "ws:" && isLoopback) return parsed;
  throw new Error(
    `Relay URL must use wss:// (or ws:// on 127.0.0.1/localhost), got "${parsed.protocol}"`,
  );
}

/** Outbound WebSocket client that receives pushed events from a remote webhook relay into EventBus. */
export function startEventRelayClient(options: RelayClientOptions): RelayClientHandle {
  const parsedUrl = assertSafeRelayUrl(options.url);
  if (options.token) {
    parsedUrl.searchParams.set("token", options.token);
  }
  const minBackoff = Math.max(50, options.minBackoffMs ?? 1_000);
  const maxBackoff = Math.max(minBackoff, options.maxBackoffMs ?? 30_000);

  let closed = false;
  let backoffMs = minBackoff;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let socket: WebSocket | undefined;

  const scheduleReconnect = (): void => {
    if (closed) return;
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoff, backoffMs * 2);
    reconnectTimer = setTimeout(connect, delay);
    reconnectTimer.unref?.();
  };

  const connect = (): void => {
    if (closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(parsedUrl.toString());
    } catch (err) {
      log.warn("Relay WebSocket construction failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
      backoffMs = minBackoff;
      log.info("Connected to event relay", { host: parsedUrl.host });
    });

    ws.addEventListener("message", (evt) => {
      const raw = typeof evt.data === "string" ? evt.data : "";
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed.topic !== "string" || !isValidTopic(parsed.topic)) return;
        const payload =
          typeof parsed.payload === "object" &&
          parsed.payload !== null &&
          !Array.isArray(parsed.payload)
            ? (parsed.payload as Record<string, unknown>)
            : {};
        const source = typeof parsed.source === "string" ? parsed.source : "relay";
        options.bus.publish({ topic: parsed.topic, source, payload });
      } catch (err) {
        log.warn("Ignored malformed relay message", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    ws.addEventListener("close", () => {
      if (socket === ws) socket = undefined;
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // Follow-up close event triggers reconnect backoff.
    });
  };

  connect();

  return {
    close(): void {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      try {
        socket?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      socket = undefined;
    },
  };
}
