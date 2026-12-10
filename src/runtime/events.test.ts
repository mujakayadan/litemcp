import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafeRelayUrl,
  EventBus,
  matchesTopic,
  normalizeWebhookEvent,
  verifyWebhookSignature,
} from "./events.ts";
import { createServeHub, type ServeHubHandle } from "./serve.ts";

let hub: ServeHubHandle | undefined;

afterEach(async () => {
  if (hub) {
    await hub.close();
    hub = undefined;
  }
});

async function listenHub(
  options: Parameters<typeof createServeHub>[0],
): Promise<{ hub: ServeHubHandle; baseUrl: string }> {
  const created = createServeHub(options);
  hub = created;
  await new Promise<void>((resolve, reject) => {
    created.server.once("error", reject);
    created.server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = created.server.address();
  if (!addr || typeof addr === "string") throw new Error("Hub did not bind to TCP port");
  return { hub: created, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("EventBus", () => {
  it("publishes, filters by exact/wildcard topic, and bounds history", () => {
    const bus = new EventBus({ maxHistory: 3 });
    expect(matchesTopic("github.check_suite", "github.*")).toBe(true);
    expect(matchesTopic("vercel.deployment", "github.*")).toBe(false);
    expect(matchesTopic("vercel.deployment", "*")).toBe(true);

    bus.publish({ topic: "github.check_suite", payload: { n: 1 } });
    bus.publish({ topic: "vercel.deployment", payload: { n: 2 } });
    bus.publish({ topic: "github.workflow_run", payload: { n: 3 } });
    bus.publish({ topic: "github.pr.checks", payload: { n: 4 } });

    expect(bus.lastSeq).toBe(4);
    const all = bus.list();
    expect(all.map((e) => e.seq)).toEqual([2, 3, 4]);
    const gh = bus.list({ topic: "github.*", afterSeq: 2 });
    expect(gh.map((e) => e.seq)).toEqual([3, 4]);
    expect(() => bus.publish({ topic: "bad topic with spaces" })).toThrow(/Invalid event topic/);
  });

  it("wakes waiters immediately on live publish, replays afterSeq, and handles timeout/abort", async () => {
    const bus = new EventBus();
    const first = bus.publish({ topic: "github.pr.checks", payload: { pr: 1 } });

    const replayed = await bus.wait({ topic: "github.*", afterSeq: 0, timeoutMs: 500 });
    expect(replayed?.seq).toBe(first.seq);

    const liveWait = bus.wait({ topic: "github.*", afterSeq: first.seq, timeoutMs: 2_000 });
    const second = bus.publish({ topic: "github.workflow_run", payload: { pr: 1, ok: true } });
    expect((await liveWait)?.seq).toBe(second.seq);

    const timedOut = await bus.wait({ topic: "vercel.*", afterSeq: 0, timeoutMs: 25 });
    expect(timedOut).toBeNull();

    const ac = new AbortController();
    const abortedWait = bus.wait({ topic: "vercel.*", timeoutMs: 2_000, signal: ac.signal });
    ac.abort();
    expect(await abortedWait).toBeNull();
  });

  it("enforces payload size and subscriber caps", () => {
    const bus = new EventBus({ maxSubscribers: 1 });
    expect(() =>
      bus.publish({ topic: "test.big", payload: { blob: "x".repeat(70 * 1024) } }),
    ).toThrow(/exceeds/);

    const unsub = bus.subscribe({ topic: "*" }, () => {});
    expect(() => bus.subscribe({ topic: "*" }, () => {})).toThrow(/Maximum concurrent/);
    unsub();
    expect(bus.subscriberCount).toBe(0);
  });
});

describe("webhook verification and relay URL safety", () => {
  it("verifies HMAC signatures for github, vercel, and digitalocean", () => {
    const secret = "test-webhook-secret";
    const raw = Buffer.from(JSON.stringify({ action: "completed" }), "utf8");

    const ghSig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    expect(verifyWebhookSignature("github", raw, { "x-hub-signature-256": ghSig }, secret)).toBe(
      true,
    );
    expect(
      verifyWebhookSignature("github", raw, { "x-hub-signature-256": "sha256=deadbeef" }, secret),
    ).toBe(false);

    const vcSig = createHmac("sha1", secret).update(raw).digest("hex");
    expect(verifyWebhookSignature("vercel", raw, { "x-vercel-signature": vcSig }, secret)).toBe(
      true,
    );

    const doSig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    expect(verifyWebhookSignature("digitalocean", raw, { "x-do-signature": doSig }, secret)).toBe(
      true,
    );

    const normalized = normalizeWebhookEvent(
      "github",
      { "x-github-event": "check_suite", "x-github-delivery": "del-1" },
      { action: "completed", repository: { full_name: "acme/app" } },
    );
    expect(normalized.topic).toBe("github.check_suite");
    expect(normalized.source).toBe("webhook:github");
    expect(normalized.payload?.repo).toBe("acme/app");
  });

  it("requires wss:// for non-loopback relays", () => {
    expect(assertSafeRelayUrl("wss://relay.example.com/ws").protocol).toBe("wss:");
    expect(assertSafeRelayUrl("ws://127.0.0.1:9000/ws").protocol).toBe("ws:");
    expect(() => assertSafeRelayUrl("ws://relay.example.com/ws")).toThrow(/wss:\/\//);
    expect(() => assertSafeRelayUrl("https://relay.example.com/ws")).toThrow(/wss:\/\//);
  });
});

describe("serve hub event endpoints and webhooks", () => {
  it("serves /events, /events/wait, /events/stream, and verified /webhooks/github", async () => {
    const token = "hub-test-token";
    const webhookSecret = "gh-secret-123";
    const { baseUrl } = await listenHub({
      token,
      webhookSecrets: { github: webhookSecret },
    });
    const authHeaders = { authorization: `Bearer ${token}` };

    // Unauthorized access is refused.
    const unauth = await fetch(`${baseUrl}/events`);
    expect(unauth.status).toBe(401);

    // Unconfigured webhook provider fails closed with 404.
    const unconfigured = await fetch(`${baseUrl}/webhooks/vercel`, {
      method: "POST",
      body: JSON.stringify({ type: "deployment.ready" }),
    });
    expect(unconfigured.status).toBe(404);

    // Publish via POST /events and read back via GET /events.
    const created = await fetch(`${baseUrl}/events`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        topic: "github.pr.checks",
        source: "ops-wait",
        payload: { repo: "acme/app", pr: 42, status: "pass" },
      }),
    });
    expect(created.status).toBe(201);
    const createdEvent = (await created.json()) as { seq: number; topic: string };
    expect(createdEvent.seq).toBe(1);

    const listed = await fetch(`${baseUrl}/events?topic=github.*&afterSeq=0`, {
      headers: authHeaders,
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { lastSeq: number; events: Array<{ seq: number }> };
    expect(listedBody.lastSeq).toBe(1);
    expect(listedBody.events.map((e) => e.seq)).toEqual([1]);

    // Start a blocking waiter on github.check_suite, then trigger it via signed GitHub webhook.
    const waitPromise = fetch(
      `${baseUrl}/events/wait?topic=github.check_suite&afterSeq=1&timeoutMs=3000`,
      { headers: authHeaders },
    );
    await new Promise((r) => setTimeout(r, 25));

    const hookPayload = JSON.stringify({
      action: "completed",
      repository: { full_name: "acme/app" },
    });
    const badHook = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "check_suite",
        "x-hub-signature-256": "sha256=0000",
      },
      body: hookPayload,
    });
    expect(badHook.status).toBe(401);

    const goodSig = `sha256=${createHmac("sha256", webhookSecret).update(hookPayload).digest("hex")}`;
    const goodHook = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "check_suite",
        "x-github-delivery": "delivery-42",
        "x-hub-signature-256": goodSig,
      },
      body: hookPayload,
    });
    expect(goodHook.status).toBe(202);

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as {
      matched: boolean;
      event: { seq: number; topic: string; source: string };
    };
    expect(waitBody.matched).toBe(true);
    expect(waitBody.event.seq).toBe(2);
    expect(waitBody.event.topic).toBe("github.check_suite");
    expect(waitBody.event.source).toBe("webhook:github");

    // SSE stream replays events after afterSeq=1 and stays clean on abort.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events/stream?topic=github.*&afterSeq=1`, {
      headers: authHeaders,
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    let sseChunk = "";
    if (reader) {
      const { value } = await reader.read();
      sseChunk = new TextDecoder().decode(value);
      await reader.cancel();
    }
    sseAbort.abort();
    expect(sseChunk).toContain("event: github.check_suite");

    // /health exposes event counters.
    const health = await fetch(`${baseUrl}/health`);
    const healthBody = (await health.json()) as {
      events: { lastSeq: number; subscribers: number };
    };
    expect(healthBody.events.lastSeq).toBe(2);
  });
});
