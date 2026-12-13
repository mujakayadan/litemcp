import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeActionBinding,
  listPasskeys,
  revokePasskey,
  savePasskey,
  spkiB64UrlToPem,
  verifyWebAuthnAssertion,
  type WebAuthnAssertionPayload,
} from "./approval.ts";
import { EventBus } from "./events.ts";
import { createServeHub } from "./serve.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildSignedAssertion(params: {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  credentialId: string;
  challengeB64Url: string;
  origin: string;
  rpId?: string;
  flags?: number;
  signCount?: number;
}): WebAuthnAssertionPayload {
  const rpIdHash = createHash("sha256")
    .update(params.rpId ?? "localhost", "utf8")
    .digest();
  const flagsBuf = Buffer.from([params.flags ?? 0x05]); // UP (0x01) | UV (0x04)
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32BE(params.signCount ?? 1, 0);
  const authData = Buffer.concat([rpIdHash, flagsBuf, countBuf]);

  const clientDataBytes = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: params.challengeB64Url,
      origin: params.origin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const clientDataHash = createHash("sha256").update(clientDataBytes).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const signature = sign("sha256", signedData, params.privateKey);

  return {
    credentialId: params.credentialId,
    clientDataJSON: clientDataBytes.toString("base64url"),
    authenticatorData: authData.toString("base64url"),
    signature: signature.toString("base64url"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("WebAuthn Passkey Human Approval Broker", () => {
  it("stores, lists, revokes passkeys and binds action hashes deterministically", () => {
    const dir = makeTempDir("litemcp-passkey-store-");
    const storePath = join(dir, "passkeys.json");
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spkiB64Url = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    const pem = spkiB64UrlToPem(spkiB64Url);

    savePasskey(
      {
        id: "pk_test1",
        credentialIdB64Url: "cred-1",
        publicKeyPem: pem,
        alg: -7,
        signCount: 0,
        label: "laptop-hello",
        rpId: "localhost",
        createdAt: "2026-12-13T00:00:00.000Z",
      },
      storePath,
    );
    expect(listPasskeys(storePath)).toHaveLength(1);
    expect(revokePasskey("pk_test1", storePath)).toBe(true);
    expect(listPasskeys(storePath)).toHaveLength(0);

    const a = computeActionBinding(
      { tool: "do_destroy", summary: "Destroy VM", args: { id: 1, b: 2 }, price: "$1.57/hr" },
      "n1",
      "2026-12-13T01:00:00.000Z",
    );
    const b = computeActionBinding(
      { tool: "do_destroy", summary: "Destroy VM", args: { b: 2, id: 1 }, price: "$1.57/hr" },
      "n1",
      "2026-12-13T01:00:00.000Z",
    );
    const tampered = computeActionBinding(
      { tool: "do_destroy", summary: "Destroy VM", args: { b: 2, id: 2 }, price: "$1.57/hr" },
      "n1",
      "2026-12-13T01:00:00.000Z",
    );
    expect(a.actionHash).toBe(b.actionHash);
    expect(a.actionHash).not.toBe(tampered.actionHash);
  });

  it("verifies ES256 WebAuthn assertions and rejects tampered challenge, origin, UV, or signCount", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const cred = {
      id: "pk_1",
      credentialIdB64Url: "cred-ec-1",
      publicKeyPem: pem,
      alg: -7,
      signCount: 5,
      label: "hello",
      rpId: "localhost",
      createdAt: "2026-12-13T00:00:00.000Z",
    };
    const { challengeB64Url } = computeActionBinding(
      { tool: "github_pr_merge", summary: "Merge #42 to main" },
      "nonce-1",
      "2026-12-13T02:00:00.000Z",
    );

    const valid = verifyWebAuthnAssertion({
      assertion: buildSignedAssertion({
        privateKey,
        credentialId: cred.credentialIdB64Url,
        challengeB64Url,
        origin: "http://localhost:47821",
        signCount: 6,
      }),
      credential: cred,
      expectedChallengeB64Url: challengeB64Url,
      expectedOrigins: ["http://localhost:47821"],
      expectedRpId: "localhost",
    });
    expect(valid).toEqual({ valid: true, newSignCount: 6 });

    const badUv = verifyWebAuthnAssertion({
      assertion: buildSignedAssertion({
        privateKey,
        credentialId: cred.credentialIdB64Url,
        challengeB64Url,
        origin: "http://localhost:47821",
        flags: 0x01, // UP only, missing UV
        signCount: 6,
      }),
      credential: cred,
      expectedChallengeB64Url: challengeB64Url,
      expectedOrigins: ["http://localhost:47821"],
      expectedRpId: "localhost",
    });
    expect(badUv.valid).toBe(false);
    expect(badUv.reason).toContain("User Verification");

    const badOrigin = verifyWebAuthnAssertion({
      assertion: buildSignedAssertion({
        privateKey,
        credentialId: cred.credentialIdB64Url,
        challengeB64Url,
        origin: "https://evil.example",
        signCount: 6,
      }),
      credential: cred,
      expectedChallengeB64Url: challengeB64Url,
      expectedOrigins: ["http://localhost:47821"],
      expectedRpId: "localhost",
    });
    expect(badOrigin.valid).toBe(false);

    const badCount = verifyWebAuthnAssertion({
      assertion: buildSignedAssertion({
        privateKey,
        credentialId: cred.credentialIdB64Url,
        challengeB64Url,
        origin: "http://localhost:47821",
        signCount: 5, // did not advance
      }),
      credential: cred,
      expectedChallengeB64Url: challengeB64Url,
      expectedOrigins: ["http://localhost:47821"],
      expectedRpId: "localhost",
    });
    expect(badCount.valid).toBe(false);
  });

  it("handles full /approvals -> /approve/:id/verify -> EventBus flow on litemcp serve", async () => {
    const dir = makeTempDir("litemcp-hub-approval-");
    const storePath = join(dir, "passkeys.json");
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    savePasskey(
      {
        id: "pk_hub",
        credentialIdB64Url: "cred-hub-1",
        publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
        alg: -7,
        signCount: 0,
        label: "hub-device",
        rpId: "localhost",
        createdAt: "2026-12-13T00:00:00.000Z",
      },
      storePath,
    );

    const eventBus = new EventBus();
    const hub = createServeHub({
      token: "hub-secret-token",
      port: 0,
      passkeyStorePath: storePath,
      eventBus,
    });
    await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));

    try {
      const addr = hub.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const origin = `http://localhost:${port}`;
      const createRes = await fetch(`${origin}/approvals`, {
        method: "POST",
        headers: {
          authorization: "Bearer hub-secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tool: "digitalocean_droplet_destroy",
          summary: "Destroy GPU droplet",
          args: { dropletId: 627445951 },
          price: "$1.57/hr",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        id: string;
        challengeB64Url: string;
        approveUrl: string;
      };
      expect(created.approveUrl).toBe(`${origin}/approve/${created.id}`);

      const pageRes = await fetch(created.approveUrl);
      expect(pageRes.status).toBe(200);
      expect(await pageRes.text()).toContain("Destroy GPU droplet");

      const evilRes = await fetch(`${origin}/approve/${created.id}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ action: "deny" }),
      });
      expect(evilRes.status).toBe(403);

      const waiterPromise = fetch(`${origin}/approvals/${created.id}?waitMs=5000`, {
        headers: { authorization: "Bearer hub-secret-token" },
      }).then((r) => r.json() as Promise<{ status: string; method: string; credentialId: string }>);

      const assertion = buildSignedAssertion({
        privateKey,
        credentialId: "cred-hub-1",
        challengeB64Url: created.challengeB64Url,
        origin,
        signCount: 1,
      });
      const verifyRes = await fetch(`${origin}/approve/${created.id}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ action: "approve", ...assertion }),
      });
      expect(verifyRes.status).toBe(200);

      const settled = await waiterPromise;
      expect(settled.status).toBe("approved");
      expect(settled.method).toBe("webauthn");
      expect(settled.credentialId).toBe("pk_hub");

      const events = eventBus.list({ topic: "approval.*" });
      expect(events.map((e) => e.topic)).toEqual(["approval.pending", "approval.approved"]);
    } finally {
      await hub.close();
    }
  });
});
