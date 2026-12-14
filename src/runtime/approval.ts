import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createLogger } from "../logger.ts";

const log = createLogger("litemcp:approval");

const DEFAULT_APPROVAL_TTL_MS = 120_000;
const MAX_PENDING_APPROVALS = 100;
const WEBAUTHN_FLAG_UP = 0x01;
const WEBAUTHN_FLAG_UV = 0x04;

export type ApprovalMode = "auto" | "passkey" | "native-os" | "typed";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type ApprovalMethod = "webauthn" | "windows-hello" | "touch-id" | "typed" | "denied";

export interface StoredPasskey {
  id: string;
  credentialIdB64Url: string;
  publicKeyPem: string;
  alg: number;
  signCount: number;
  label: string;
  rpId: string;
  createdAt: string;
}

interface PasskeyStoreFile {
  version: 1;
  credentials: StoredPasskey[];
}

export interface ApprovalAction {
  tool: string;
  summary: string;
  args?: Record<string, unknown> | undefined;
  scope?: string | undefined;
  price?: string | undefined;
}

export interface ApprovalReceipt {
  id: string;
  status: ApprovalStatus;
  actionHash: string;
  challengeB64Url: string;
  tool: string;
  summary: string;
  scope?: string | undefined;
  price?: string | undefined;
  method?: ApprovalMethod | undefined;
  credentialId?: string | undefined;
  signatureB64Url?: string | undefined;
  verifiedAt?: string | undefined;
  expiresAt: string;
  reason?: string | undefined;
}

export interface WebAuthnAssertionPayload {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

export interface WebAuthnVerifyResult {
  valid: boolean;
  reason?: string | undefined;
  newSignCount?: number | undefined;
}

export interface NativeOsVerifyResult {
  verified: boolean;
  method: "windows-hello" | "touch-id" | "unavailable";
  reason?: string | undefined;
}

export interface PendingApprovalRecord {
  id: string;
  nonce: string;
  action: ApprovalAction;
  actionHash: string;
  challengeB64Url: string;
  createdAtMs: number;
  expiresAtMs: number;
  receipt: ApprovalReceipt;
  waiters: Set<(receipt: ApprovalReceipt) => void>;
}

/** Resolve the per-user passkey store path (`~/.litemcp/passkeys.json` or `$XDG_CONFIG_HOME/litemcp/passkeys.json`). */
export function defaultPasskeyStorePath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, "litemcp", "passkeys.json");
  return join(homedir(), ".litemcp", "passkeys.json");
}

function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Windows ACLs govern user profile permissions.
  }
}

/** Read enrolled passkeys safely, tolerating missing or corrupt JSON. */
export function readPasskeyStore(storePath = defaultPasskeyStorePath()): PasskeyStoreFile {
  if (!existsSync(storePath)) return { version: 1, credentials: [] };
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Partial<PasskeyStoreFile>;
    if (parsed.version !== 1 || !Array.isArray(parsed.credentials)) {
      return { version: 1, credentials: [] };
    }
    return { version: 1, credentials: parsed.credentials };
  } catch {
    return { version: 1, credentials: [] };
  }
}

/** Write the passkey store atomically with owner-only `0600` permissions. */
export function writePasskeyStore(
  store: PasskeyStoreFile,
  storePath = defaultPasskeyStorePath(),
): void {
  mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${storePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  tryChmod(tmpPath, 0o600);
  try {
    renameSync(tmpPath, storePath);
    tryChmod(storePath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure on error path.
    }
    throw err;
  }
}

/** List enrolled passkey metadata (public keys only, never secrets). */
export function listPasskeys(storePath = defaultPasskeyStorePath()): StoredPasskey[] {
  return readPasskeyStore(storePath).credentials;
}

/** Save or update an enrolled passkey credential in the store. */
export function savePasskey(
  cred: StoredPasskey,
  storePath = defaultPasskeyStorePath(),
): StoredPasskey {
  const store = readPasskeyStore(storePath);
  const idx = store.credentials.findIndex((c) => c.credentialIdB64Url === cred.credentialIdB64Url);
  if (idx >= 0) store.credentials[idx] = cred;
  else store.credentials.push(cred);
  writePasskeyStore(store, storePath);
  return cred;
}

/** Remove an enrolled passkey by short `id` or `credentialIdB64Url`. */
export function revokePasskey(idOrCredId: string, storePath = defaultPasskeyStorePath()): boolean {
  const store = readPasskeyStore(storePath);
  const before = store.credentials.length;
  store.credentials = store.credentials.filter(
    (c) => c.id !== idOrCredId && c.credentialIdB64Url !== idOrCredId,
  );
  if (store.credentials.length === before) return false;
  writePasskeyStore(store, storePath);
  return true;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

/** Compute a deterministic SHA-256 action digest and base64url WebAuthn challenge bound to exact action fields. */
export function computeActionBinding(
  action: ApprovalAction,
  nonce: string,
  expiresAt: string,
): { actionHash: string; challengeB64Url: string } {
  const payload = canonicalJson({
    tool: action.tool,
    summary: action.summary,
    args: action.args ?? {},
    scope: action.scope ?? "",
    price: action.price ?? "",
    nonce,
    expiresAt,
  });
  const digest = createHash("sha256").update(payload, "utf8").digest();
  return {
    actionHash: digest.toString("hex"),
    challengeB64Url: digest.toString("base64url"),
  };
}

/** Convert a browser `response.getPublicKey()` base64url SPKI DER key into validated PEM. */
export function spkiB64UrlToPem(spkiB64Url: string): string {
  const der = Buffer.from(spkiB64Url, "base64url");
  const keyObj = createPublicKey({ key: der, format: "der", type: "spki" });
  const keyType = keyObj.asymmetricKeyType;
  if (keyType !== "ec" && keyType !== "rsa") {
    throw new Error(`Unsupported WebAuthn public key type: ${String(keyType)}`);
  }
  return keyObj.export({ format: "pem", type: "spki" }).toString();
}

function constantTimeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Verify a WebAuthn `navigator.credentials.get` assertion bound to an action challenge. */
export function verifyWebAuthnAssertion(params: {
  assertion: WebAuthnAssertionPayload;
  credential: StoredPasskey;
  expectedChallengeB64Url: string;
  expectedOrigins: string[];
  expectedRpId: string;
  requireUserVerification?: boolean | undefined;
}): WebAuthnVerifyResult {
  const {
    assertion,
    credential,
    expectedChallengeB64Url,
    expectedOrigins,
    expectedRpId,
    requireUserVerification = true,
  } = params;

  const clientDataBytes = Buffer.from(assertion.clientDataJSON, "base64url");
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(clientDataBytes.toString("utf8")) as {
      type?: unknown;
      challenge?: unknown;
      origin?: unknown;
    };
  } catch {
    return { valid: false, reason: "Invalid clientDataJSON." };
  }

  if (clientData.type !== "webauthn.get") {
    return { valid: false, reason: `Unexpected WebAuthn type: ${String(clientData.type)}` };
  }
  if (
    typeof clientData.challenge !== "string" ||
    !constantTimeEqualStr(clientData.challenge, expectedChallengeB64Url)
  ) {
    return { valid: false, reason: "WebAuthn challenge mismatch." };
  }
  if (typeof clientData.origin !== "string" || !expectedOrigins.includes(clientData.origin)) {
    return { valid: false, reason: `Untrusted WebAuthn origin: ${String(clientData.origin)}` };
  }

  const authData = Buffer.from(assertion.authenticatorData, "base64url");
  if (authData.length < 37) {
    return { valid: false, reason: "Authenticator data is too short." };
  }
  const rpIdHash = authData.subarray(0, 32);
  const expectedRpIdHash = createHash("sha256").update(expectedRpId, "utf8").digest();
  if (!timingSafeEqual(rpIdHash, expectedRpIdHash)) {
    return { valid: false, reason: "WebAuthn RP ID hash mismatch." };
  }

  const flags = authData[32] ?? 0;
  if ((flags & WEBAUTHN_FLAG_UP) === 0) {
    return { valid: false, reason: "User Presence (UP) flag not set." };
  }
  if (requireUserVerification && (flags & WEBAUTHN_FLAG_UV) === 0) {
    return { valid: false, reason: "User Verification (UV / biometric or PIN) flag not set." };
  }

  const newSignCount = authData.readUInt32BE(33);
  if (credential.signCount > 0 && newSignCount > 0 && newSignCount <= credential.signCount) {
    return { valid: false, reason: "WebAuthn signCount did not advance (possible cloned key)." };
  }

  const clientDataHash = createHash("sha256").update(clientDataBytes).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const signature = Buffer.from(assertion.signature, "base64url");

  try {
    const publicKey = createPublicKey(credential.publicKeyPem);
    const ok = verify("sha256", signedData, publicKey, signature);
    if (!ok)
      return { valid: false, reason: "Cryptographic WebAuthn signature verification failed." };
  } catch (err) {
    return {
      valid: false,
      reason: `Signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { valid: true, newSignCount };
}

/** Invoke native OS biometric verification (Windows Hello / macOS Touch ID) when available. */
export function verifyNativeOsPresence(summary: string): NativeOsVerifyResult {
  if (process.platform === "win32") {
    const psScript = [
      "[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null",
      "$op = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($env:LITEMCP_APPROVAL_SUMMARY)",
      "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0].MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult])",
      "$res = $asTask.Invoke($null, @($op)).GetAwaiter().GetResult()",
      "Write-Output $res.ToString()",
    ].join("; ");
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        encoding: "utf8",
        timeout: 90_000,
        windowsHide: true,
        env: { ...process.env, LITEMCP_APPROVAL_SUMMARY: summary.slice(0, 240) },
      },
    );
    const out = (res.stdout ?? "").trim();
    if (res.status === 0 && out === "Verified") {
      return { verified: true, method: "windows-hello" };
    }
    return {
      verified: false,
      method: "windows-hello",
      reason:
        out || (res.stderr ?? "").trim() || "Windows Hello verification cancelled or unavailable.",
    };
  }
  return {
    verified: false,
    method: "unavailable",
    reason: `Native OS biometric dialog is not configured for ${process.platform}; use WebAuthn passkey mode.`,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function openBrowserUrl(url: string): void {
  if (process.platform === "win32") {
    const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

/** Render a self-contained dark-card HTML page for WebAuthn passkey enrollment. */
export function renderEnrollHtml(params: {
  challengeB64Url: string;
  userIdB64Url: string;
  rpId: string;
  label: string;
  enrollToken: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>litemcp — Enroll Passkey</title>
<style>
  body{margin:0;background:#0d1117;color:#f0f6fc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#161b22;border:1px solid #30363d;border-radius:16px;padding:32px;max-width:460px;width:92%;box-shadow:0 16px 48px rgba(0,0,0,.45)}
  h1{margin:0 0 8px;font-size:22px}
  p{color:#8b949e;font-size:14px;line-height:1.5}
  .pill{display:inline-block;background:#0d1117;border:1px solid #30a2ff;color:#58a6ff;padding:4px 10px;border-radius:999px;font-size:12px;font-family:ui-monospace,monospace;margin-bottom:14px}
  button{width:100%;padding:12px 16px;border-radius:10px;border:0;background:#fe428e;color:#fff;font-weight:700;font-size:15px;cursor:pointer;margin-top:16px}
  button:disabled{opacity:.5;cursor:default}
  #status{margin-top:14px;font-size:13px;font-family:ui-monospace,monospace;color:#8b949e;word-break:break-word}
</style>
</head>
<body>
<div class="card">
  <div class="pill">litemcp · WebAuthn Passkey</div>
  <h1>Enroll Biometric / Passkey</h1>
  <p>Register Windows Hello, Touch ID, PIN, or a security key for <strong>${escapeHtml(params.label)}</strong>. Private keys never leave your device.</p>
  <button id="btn">Enroll Passkey Now</button>
  <div id="status">Ready.</div>
</div>
<script>
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const btn = document.getElementById('btn');
const status = document.getElementById('status');
btn.onclick = async () => {
  btn.disabled = true;
  status.textContent = 'Waiting for Windows Hello / Touch ID / Security Key...';
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: b64uToBuf(${JSON.stringify(params.challengeB64Url)}),
        rp: { name: 'litemcp Local Approval Broker', id: ${JSON.stringify(params.rpId)} },
        user: { id: b64uToBuf(${JSON.stringify(params.userIdB64Url)}), name: ${JSON.stringify(params.label)}, displayName: ${JSON.stringify(params.label)} },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
        timeout: 60000,
        attestation: 'none'
      }
    });
    const spki = cred.response.getPublicKey();
    if (!spki) throw new Error('Browser did not return SPKI public key.');
    const alg = typeof cred.response.getPublicKeyAlgorithm === 'function' ? cred.response.getPublicKeyAlgorithm() : -7;
    const res = await fetch('/enroll/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollToken: ${JSON.stringify(params.enrollToken)},
        credentialId: bufToB64u(cred.rawId),
        publicKeySpki: bufToB64u(spki),
        alg,
        label: ${JSON.stringify(params.label)}
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Enrollment failed');
    status.style.color = '#3fb950';
    status.textContent = 'Enrolled! Passkey ID: ' + data.id + '. You may close this window.';
  } catch (err) {
    status.style.color = '#f85149';
    status.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
    btn.disabled = false;
  }
};
</script>
</body>
</html>`;
}

/** Render a self-contained dark-card HTML page for action-bound passkey approval. */
export function renderApproveHtml(params: {
  record: PendingApprovalRecord;
  credentials: StoredPasskey[];
  rpId: string;
}): string {
  const { record, credentials, rpId } = params;
  const allowIds = credentials.map((c) => c.credentialIdB64Url);
  const argsPreview = record.action.args
    ? JSON.stringify(record.action.args, null, 2).slice(0, 1200)
    : "{}";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>litemcp — Approve Action</title>
<style>
  body{margin:0;background:#0d1117;color:#f0f6fc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#161b22;border:1px solid #30363d;border-radius:16px;padding:28px;max-width:540px;width:92%;box-shadow:0 16px 48px rgba(0,0,0,.45)}
  .pill{display:inline-block;background:#0d1117;border:1px solid #fe428e;color:#fe428e;padding:4px 10px;border-radius:999px;font-size:12px;font-family:ui-monospace,monospace;margin-bottom:12px}
  h1{margin:0 0 8px;font-size:20px}
  .meta{color:#8b949e;font-size:13px;margin:4px 0}
  pre{background:#0d1117;border:1px solid #21262d;border-radius:10px;padding:12px;font-size:12px;overflow:auto;max-height:200px;color:#c9d1d9}
  .hash{font-family:ui-monospace,monospace;font-size:11px;color:#58a6ff;word-break:break-all;margin-top:8px}
  .row{display:flex;gap:10px;margin-top:18px}
  button{flex:1;padding:12px 16px;border-radius:10px;border:0;font-weight:700;font-size:14px;cursor:pointer}
  .ok{background:#2ea043;color:#fff}
  .no{background:#21262d;color:#f85149;border:1px solid #f85149}
  button:disabled{opacity:.5;cursor:default}
  #status{margin-top:14px;font-size:13px;font-family:ui-monospace,monospace;color:#8b949e}
</style>
</head>
<body>
<div class="card">
  <div class="pill">litemcp · Human Approval Required</div>
  <h1>${escapeHtml(record.action.summary)}</h1>
  <div class="meta">Tool: <strong>${escapeHtml(record.action.tool)}</strong>${record.action.price ? ` · Cost: <strong>${escapeHtml(record.action.price)}</strong>` : ""}${record.action.scope ? ` · Scope: <strong>${escapeHtml(record.action.scope)}</strong>` : ""}</div>
  <pre>${escapeHtml(argsPreview)}</pre>
  <div class="hash">Action SHA-256: ${escapeHtml(record.actionHash)}</div>
  <div class="row">
    <button id="approve" class="ok">Approve with Passkey</button>
    <button id="deny" class="no">Deny</button>
  </div>
  <div id="status">Waiting for your decision...</div>
</div>
<script>
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const approveBtn = document.getElementById('approve');
const denyBtn = document.getElementById('deny');
const status = document.getElementById('status');
const post = (body) => fetch('/approve/' + ${JSON.stringify(record.id)} + '/verify', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
approveBtn.onclick = async () => {
  approveBtn.disabled = denyBtn.disabled = true;
  status.textContent = 'Verifying via Windows Hello / Touch ID / Passkey...';
  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: b64uToBuf(${JSON.stringify(record.challengeB64Url)}),
        rpId: ${JSON.stringify(rpId)},
        allowCredentials: ${JSON.stringify(allowIds)}.map(id => ({ type: 'public-key', id: b64uToBuf(id) })),
        userVerification: 'required',
        timeout: 60000
      }
    });
    const res = await post({
      action: 'approve',
      credentialId: bufToB64u(assertion.rawId),
      clientDataJSON: bufToB64u(assertion.response.clientDataJSON),
      authenticatorData: bufToB64u(assertion.response.authenticatorData),
      signature: bufToB64u(assertion.response.signature)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Verification failed');
    status.style.color = '#3fb950';
    status.textContent = 'Approved cryptographically! You may close this window.';
  } catch (err) {
    status.style.color = '#f85149';
    status.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
    approveBtn.disabled = denyBtn.disabled = false;
  }
};
denyBtn.onclick = async () => {
  approveBtn.disabled = denyBtn.disabled = true;
  await post({ action: 'deny', reason: 'Denied by user in approval UI.' });
  status.style.color = '#f85149';
  status.textContent = 'Denied. You may close this window.';
};
</script>
</body>
</html>`;
}

/** In-memory bounded approval broker managing action-bound WebAuthn approvals and waiters. */
export class ApprovalBroker {
  private readonly records = new Map<string, PendingApprovalRecord>();
  private readonly storePath: string;
  private readonly rpId: string;
  private readonly onTransition?: ((receipt: ApprovalReceipt) => void) | undefined;

  constructor(options?: {
    storePath?: string | undefined;
    rpId?: string | undefined;
    onTransition?: ((receipt: ApprovalReceipt) => void) | undefined;
  }) {
    this.storePath = options?.storePath ?? defaultPasskeyStorePath();
    this.rpId = options?.rpId ?? "localhost";
    this.onTransition = options?.onTransition;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, rec] of this.records) {
      if (rec.receipt.status === "pending" && now >= rec.expiresAtMs) {
        this.settle(rec, {
          ...rec.receipt,
          status: "expired",
          reason: "Approval request expired.",
        });
      }
      if (rec.receipt.status !== "pending" && now - rec.expiresAtMs > 300_000) {
        this.records.delete(id);
      }
    }
    while (this.records.size > MAX_PENDING_APPROVALS) {
      const oldest = this.records.keys().next().value;
      if (!oldest) break;
      this.records.delete(oldest);
    }
  }

  private settle(rec: PendingApprovalRecord, next: ApprovalReceipt): void {
    rec.receipt = next;
    for (const waiter of rec.waiters) waiter(next);
    rec.waiters.clear();
    this.onTransition?.(next);
  }

  create(action: ApprovalAction, ttlMs = DEFAULT_APPROVAL_TTL_MS): PendingApprovalRecord {
    this.prune();
    const id = randomBytes(12).toString("hex");
    const nonce = randomBytes(16).toString("base64url");
    const createdAtMs = Date.now();
    const expiresAtMs = createdAtMs + Math.max(5_000, Math.min(ttlMs, 600_000));
    const expiresAt = new Date(expiresAtMs).toISOString();
    const { actionHash, challengeB64Url } = computeActionBinding(action, nonce, expiresAt);
    const receipt: ApprovalReceipt = {
      id,
      status: "pending",
      actionHash,
      challengeB64Url,
      tool: action.tool,
      summary: action.summary,
      scope: action.scope,
      price: action.price,
      expiresAt,
    };
    const rec: PendingApprovalRecord = {
      id,
      nonce,
      action,
      actionHash,
      challengeB64Url,
      createdAtMs,
      expiresAtMs,
      receipt,
      waiters: new Set(),
    };
    this.records.set(id, rec);
    this.onTransition?.(receipt);
    return rec;
  }

  get(id: string): PendingApprovalRecord | undefined {
    this.prune();
    return this.records.get(id);
  }

  hasPending(): boolean {
    this.prune();
    for (const rec of this.records.values()) {
      if (rec.receipt.status === "pending") return true;
    }
    return false;
  }

  waitFor(id: string, waitMs: number): Promise<ApprovalReceipt | undefined> {
    const rec = this.get(id);
    if (!rec) return Promise.resolve(undefined);
    if (rec.receipt.status !== "pending" || waitMs <= 0) return Promise.resolve(rec.receipt);
    return new Promise((resolve) => {
      const clamped = Math.min(waitMs, Math.max(1_000, rec.expiresAtMs - Date.now()));
      const timer = setTimeout(() => {
        rec.waiters.delete(onDone);
        this.prune();
        resolve(rec.receipt);
      }, clamped);
      const onDone = (receipt: ApprovalReceipt): void => {
        clearTimeout(timer);
        resolve(receipt);
      };
      rec.waiters.add(onDone);
    });
  }

  deny(id: string, reason = "Denied by user."): ApprovalReceipt | undefined {
    const rec = this.get(id);
    if (!rec) return undefined;
    if (rec.receipt.status !== "pending") return rec.receipt;
    this.settle(rec, {
      ...rec.receipt,
      status: "denied",
      method: "denied",
      verifiedAt: new Date().toISOString(),
      reason,
    });
    return rec.receipt;
  }

  verifyAssertion(
    id: string,
    assertion: WebAuthnAssertionPayload,
    expectedOrigins: string[],
  ): { ok: true; receipt: ApprovalReceipt } | { ok: false; error: string } {
    const rec = this.get(id);
    if (!rec) return { ok: false, error: "Approval request not found." };
    if (rec.receipt.status !== "pending") {
      return { ok: false, error: `Approval already settled (${rec.receipt.status}).` };
    }
    const creds = listPasskeys(this.storePath);
    const cred = creds.find((c) => c.credentialIdB64Url === assertion.credentialId);
    if (!cred) return { ok: false, error: "Unknown passkey credential." };

    const check = verifyWebAuthnAssertion({
      assertion,
      credential: cred,
      expectedChallengeB64Url: rec.challengeB64Url,
      expectedOrigins,
      expectedRpId: this.rpId,
      requireUserVerification: true,
    });
    if (!check.valid) {
      return { ok: false, error: check.reason ?? "WebAuthn verification failed." };
    }
    if (check.newSignCount !== undefined && check.newSignCount > cred.signCount) {
      savePasskey({ ...cred, signCount: check.newSignCount }, this.storePath);
    }
    this.settle(rec, {
      ...rec.receipt,
      status: "approved",
      method: "webauthn",
      credentialId: cred.id,
      signatureB64Url: assertion.signature,
      verifiedAt: new Date().toISOString(),
    });
    return { ok: true, receipt: rec.receipt };
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > 65_536) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

/** Run a standalone localhost passkey enrollment flow (works without a running hub). */
export async function runStandaloneEnrollFlow(options?: {
  label?: string | undefined;
  storePath?: string | undefined;
  timeoutMs?: number | undefined;
  openBrowser?: ((url: string) => void) | undefined;
}): Promise<StoredPasskey> {
  const label = options?.label?.trim() || "default-device";
  const storePath = options?.storePath ?? defaultPasskeyStorePath();
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const open = options?.openBrowser ?? openBrowserUrl;
  const enrollToken = randomBytes(24).toString("base64url");
  const challengeB64Url = randomBytes(32).toString("base64url");
  const userIdB64Url = randomBytes(16).toString("base64url");

  const server = createServer();
  let finish!: (cred: StoredPasskey) => void;
  let fail!: (err: Error) => void;
  const done = new Promise<StoredPasskey>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });

  server.on("request", async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/enroll") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        renderEnrollHtml({
          challengeB64Url,
          userIdB64Url,
          rpId: "localhost",
          label,
          enrollToken,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/enroll/verify") {
      try {
        const body = await readJsonBody(req);
        if (
          typeof body.enrollToken !== "string" ||
          !constantTimeEqualStr(body.enrollToken, enrollToken)
        ) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid enrollment token." }));
          return;
        }
        if (typeof body.credentialId !== "string" || typeof body.publicKeySpki !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Missing credentialId or publicKeySpki." }));
          return;
        }
        const pem = spkiB64UrlToPem(body.publicKeySpki);
        const stored: StoredPasskey = {
          id: `pk_${randomBytes(4).toString("hex")}`,
          credentialIdB64Url: body.credentialId,
          publicKeyPem: pem,
          alg: typeof body.alg === "number" ? body.alg : -7,
          signCount: 0,
          label: typeof body.label === "string" && body.label.trim() ? body.label.trim() : label,
          rpId: "localhost",
          createdAt: new Date().toISOString(),
        };
        savePasskey(stored, storePath);
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true, id: stored.id }));
        finish(stored);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: msg }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const timer = setTimeout(
    () => fail(new Error(`Passkey enrollment timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind enrollment server.");
    const enrollUrl = `http://localhost:${addr.port}/enroll`;
    log.info(`Open browser to enroll passkey: ${enrollUrl}`);
    open(enrollUrl);
    return await done;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

/** Run a standalone human approval request via WebAuthn passkey or native OS biometric prompt. */
export async function requestHumanApproval(
  action: ApprovalAction,
  options?: {
    mode?: ApprovalMode | undefined;
    storePath?: string | undefined;
    ttlMs?: number | undefined;
    openBrowser?: ((url: string) => void) | undefined;
  },
): Promise<ApprovalReceipt> {
  const storePath = options?.storePath ?? defaultPasskeyStorePath();
  const ttlMs = options?.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const creds = listPasskeys(storePath);
  const mode: ApprovalMode =
    options?.mode === "auto" || !options?.mode
      ? creds.length > 0
        ? "passkey"
        : "native-os"
      : options.mode;

  const broker = new ApprovalBroker({ storePath, rpId: "localhost" });
  const rec = broker.create(action, ttlMs);

  if (mode === "native-os") {
    const res = verifyNativeOsPresence(`${action.tool}: ${action.summary}`);
    if (res.verified) {
      return {
        ...rec.receipt,
        status: "approved",
        method: res.method === "windows-hello" ? "windows-hello" : "touch-id",
        verifiedAt: new Date().toISOString(),
      };
    }
    return {
      ...rec.receipt,
      status: "denied",
      method: "denied",
      verifiedAt: new Date().toISOString(),
      reason: res.reason ?? "Native OS biometric verification failed.",
    };
  }

  if (mode === "typed") {
    return {
      ...rec.receipt,
      status: "denied",
      method: "typed",
      reason:
        "Interactive typed confirmation requires a caller TTY; enroll a passkey via `litemcp approve enroll`.",
    };
  }

  if (creds.length === 0) {
    throw new Error(
      "No passkeys enrolled. Run `litemcp approve enroll` first (or pass `--mode native-os` for Windows Hello).",
    );
  }

  const server = createServer();
  const open = options?.openBrowser ?? openBrowserUrl;
  let boundPort = 0;

  server.on("request", async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === `/approve/${rec.id}`) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderApproveHtml({ record: rec, credentials: creds, rpId: "localhost" }));
      return;
    }
    if (req.method === "POST" && url.pathname === `/approve/${rec.id}/verify`) {
      try {
        const body = await readJsonBody(req);
        if (body.action === "deny") {
          const receipt = broker.deny(
            rec.id,
            typeof body.reason === "string" ? body.reason : "Denied by user.",
          );
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ ok: true, receipt }));
          return;
        }
        const verified = broker.verifyAssertion(
          rec.id,
          {
            credentialId: String(body.credentialId ?? ""),
            clientDataJSON: String(body.clientDataJSON ?? ""),
            authenticatorData: String(body.authenticatorData ?? ""),
            signature: String(body.signature ?? ""),
          },
          [`http://localhost:${boundPort}`, `http://127.0.0.1:${boundPort}`],
        );
        if (!verified.ok) {
          res.writeHead(403, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ error: verified.error }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true, receipt: verified.receipt }));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind approval server.");
    boundPort = addr.port;
    const approveUrl = `http://localhost:${boundPort}/approve/${rec.id}`;
    log.info(`Open browser for passkey approval: ${approveUrl}`);
    open(approveUrl);
    const settled = await broker.waitFor(rec.id, ttlMs + 1000);
    return settled ?? rec.receipt;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
