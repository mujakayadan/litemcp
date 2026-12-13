import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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

const log = createLogger("litemcp:oauth");

const EXPIRY_SKEW_MS = 60_000;
const DEFAULT_OAUTH_TIMEOUT_MS = 120_000;
const DEFAULT_DEVICE_POLL_INTERVAL_S = 5;

export const DEFAULT_CIMD_CLIENT_ID =
  "https://cdn.jsdelivr.net/gh/mujakayadan/litemcp@main/oauth/client.json";

export interface CachedOAuthEntry {
  resource: string;
  resourceUri?: string | undefined;
  accessToken: string;
  tokenType?: string | undefined;
  refreshToken?: string | undefined;
  expiresAtMs?: number | undefined;
  tokenEndpoint?: string | undefined;
  clientId?: string | undefined;
  scope?: string | undefined;
}

interface OAuthCacheFile {
  version: 1;
  entries: Record<string, CachedOAuthEntry>;
}

export interface WwwAuthenticateChallenge {
  scheme?: string | undefined;
  resourceMetadata?: string | undefined;
  scope?: string | undefined;
  error?: string | undefined;
}

export interface OAuthServerMetadata {
  issuer?: string | undefined;
  resource?: string | undefined;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string | undefined;
  deviceAuthorizationEndpoint?: string | undefined;
  clientIdMetadataDocumentSupported?: boolean | undefined;
  scope?: string | undefined;
}

export interface OAuthClientOptions {
  cachePath?: string | undefined;
  clientId?: string | undefined;
  cimdClientId?: string | undefined;
  resource?: string | undefined;
  scope?: string | undefined;
  timeoutMs?: number | undefined;
  deviceCode?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
  openBrowser?: ((url: string) => void | Promise<void>) | undefined;
}

const inflightAuthByOrigin = new Map<string, Promise<CachedOAuthEntry>>();

/** Resolve the per-user OAuth token cache file path. */
export function defaultOAuthCachePath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return join(xdg, "litemcp", "oauth-cache.json");
  }
  return join(homedir(), ".litemcp", "oauth-cache.json");
}

/** Normalize a resource URL to its origin key for shared multi-harness auth caching. */
export function normalizeResourceKey(resourceUrl: string): string {
  return new URL(resourceUrl).origin;
}

function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Windows filesystems may ignore POSIX chmod bits; user profile ACLs govern ownership.
  }
}

/** Read the cached OAuth token store safely, tolerating missing or corrupt JSON files. */
export function readOAuthCache(cachePath = defaultOAuthCachePath()): OAuthCacheFile {
  if (!existsSync(cachePath)) {
    return { version: 1, entries: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<OAuthCacheFile>;
    if (
      parsed.version !== 1 ||
      !parsed.entries ||
      typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    ) {
      return { version: 1, entries: {} };
    }
    return { version: 1, entries: parsed.entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

/** Write the OAuth cache atomically with owner-only (`0600`) file permissions. */
export function writeOAuthCache(cache: OAuthCacheFile, cachePath = defaultOAuthCachePath()): void {
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(cache, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  tryChmod(tmpPath, 0o600);
  try {
    renameSync(tmpPath, cachePath);
    tryChmod(cachePath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure on error path.
    }
    throw err;
  }
}

/** Check whether a cached entry is absent or within the expiration safety skew window. */
export function isTokenExpired(entry: CachedOAuthEntry, nowMs = Date.now()): boolean {
  if (entry.expiresAtMs === undefined) return false;
  return nowMs >= entry.expiresAtMs - EXPIRY_SKEW_MS;
}

/** Retrieve a cached OAuth entry for a resource URL if present. */
export function getCachedToken(
  resourceUrl: string,
  cachePath = defaultOAuthCachePath(),
): CachedOAuthEntry | undefined {
  const cache = readOAuthCache(cachePath);
  return cache.entries[normalizeResourceKey(resourceUrl)];
}

/** Persist a cached OAuth entry under its normalized origin key. */
export function saveCachedToken(
  entry: CachedOAuthEntry,
  cachePath = defaultOAuthCachePath(),
): void {
  const cache = readOAuthCache(cachePath);
  cache.entries[normalizeResourceKey(entry.resource)] = entry;
  writeOAuthCache(cache, cachePath);
}

/** Remove a cached OAuth entry for a resource URL. */
export function clearCachedToken(resourceUrl: string, cachePath = defaultOAuthCachePath()): void {
  const cache = readOAuthCache(cachePath);
  const key = normalizeResourceKey(resourceUrl);
  if (!(key in cache.entries)) return;
  delete cache.entries[key];
  writeOAuthCache(cache, cachePath);
}

/** Generate a PKCE verifier and S256 code challenge pair. */
export function generatePkcePair(): { verifier: string; challenge: string; method: "S256" } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

/** Parse RFC 6750 / RFC 9728 parameters from a `WWW-Authenticate` response header. */
export function parseWwwAuthenticate(header: string | null | undefined): WwwAuthenticateChallenge {
  if (!header) return {};
  const trimmed = header.trim();
  const spaceIdx = trimmed.search(/\s/);
  const scheme = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);
  const params: Record<string, string> = {};
  const paramRe = /([A-Za-z_][A-Za-z0-9_-]*)=(?:"([^"]*)"|([^,\s]+))/g;
  for (const match of rest.matchAll(paramRe)) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3];
    if (key && val !== undefined) params[key] = val;
  }
  return {
    scheme,
    resourceMetadata: params.resource_metadata,
    scope: params.scope,
    error: params.error,
  };
}

function assertHttpUrl(value: string, label: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTP(S) ${label} URL.`);
  }
  return parsed.toString();
}

async function fetchJsonSafe(
  url: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | undefined> {
  const res = await fetchImpl(url, { headers: { accept: "application/json" } });
  if (!res.ok) return undefined;
  const parsed = (await res.json()) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function canonicalResourceUri(resourceUrl: string): string {
  const parsed = new URL(resourceUrl);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function buildProtectedResourceCandidates(
  resourceUrl: string,
  challengeResourceMetadata: string | undefined,
): string[] {
  if (challengeResourceMetadata) {
    return [assertHttpUrl(challengeResourceMetadata, "resource_metadata")];
  }
  const parsed = new URL(resourceUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname && pathname !== "/") {
    return [
      `${origin}/.well-known/oauth-protected-resource${pathname}`,
      `${origin}/.well-known/oauth-protected-resource`,
    ];
  }
  return [`${origin}/.well-known/oauth-protected-resource`];
}

function extractScopes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function resolveRequestedScope(
  challengeScope: string | undefined,
  protectedScopes: string[],
  asScopes: string[],
): string | undefined {
  if (challengeScope) return challengeScope;
  const base = protectedScopes.length > 0 ? [...protectedScopes] : [...asScopes];
  if (asScopes.includes("offline_access") && !base.includes("offline_access")) {
    base.push("offline_access");
  }
  return base.length > 0 ? base.join(" ") : undefined;
}

/** Discover OAuth 2.1 authorization and token endpoints via RFC 9728 and RFC 8414 metadata. */
export async function discoverOAuthMetadata(
  resourceUrl: string,
  wwwAuthHeader: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthServerMetadata> {
  const origin = normalizeResourceKey(resourceUrl);
  const challenge = parseWwwAuthenticate(wwwAuthHeader);
  const protectedCandidates = buildProtectedResourceCandidates(
    resourceUrl,
    challenge.resourceMetadata,
  );

  let authServerBase = origin;
  let resourceUri = canonicalResourceUri(resourceUrl);
  let protectedScopes: string[] = [];

  for (const protectedUrl of protectedCandidates) {
    const protectedDoc = await fetchJsonSafe(protectedUrl, fetchImpl);
    if (!protectedDoc) continue;
    if (typeof protectedDoc.resource === "string") {
      resourceUri = assertHttpUrl(protectedDoc.resource, "resource");
    }
    const authServers = protectedDoc.authorization_servers;
    if (Array.isArray(authServers) && typeof authServers[0] === "string") {
      authServerBase = assertHttpUrl(authServers[0], "authorization_server").replace(/\/+$/, "");
    }
    protectedScopes = extractScopes(protectedDoc.scopes_supported);
    break;
  }

  const candidates = [
    `${authServerBase}/.well-known/oauth-authorization-server`,
    `${authServerBase}/.well-known/openid-configuration`,
  ];
  for (const candidate of candidates) {
    const doc = await fetchJsonSafe(candidate, fetchImpl);
    if (!doc) continue;
    const authorizationEndpoint =
      typeof doc.authorization_endpoint === "string"
        ? assertHttpUrl(doc.authorization_endpoint, "authorization_endpoint")
        : undefined;
    const tokenEndpoint =
      typeof doc.token_endpoint === "string"
        ? assertHttpUrl(doc.token_endpoint, "token_endpoint")
        : undefined;
    if (authorizationEndpoint && tokenEndpoint) {
      const asScopes = extractScopes(doc.scopes_supported);
      return {
        issuer: typeof doc.issuer === "string" ? doc.issuer : undefined,
        resource: resourceUri,
        authorizationEndpoint,
        tokenEndpoint,
        registrationEndpoint:
          typeof doc.registration_endpoint === "string"
            ? assertHttpUrl(doc.registration_endpoint, "registration_endpoint")
            : undefined,
        deviceAuthorizationEndpoint:
          typeof doc.device_authorization_endpoint === "string"
            ? assertHttpUrl(doc.device_authorization_endpoint, "device_authorization_endpoint")
            : undefined,
        clientIdMetadataDocumentSupported: doc.client_id_metadata_document_supported === true,
        scope: resolveRequestedScope(challenge.scope, protectedScopes, asScopes),
      };
    }
  }

  throw new Error(`Could not discover OAuth 2.1 authorization metadata for ${origin}`);
}

interface TokenEndpointResponse {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

function parseTokenEntry(
  resourceUrl: string,
  payload: TokenEndpointResponse,
  tokenEndpoint: string,
  clientId?: string,
  fallbackRefreshToken?: string,
  resourceUri?: string,
): CachedOAuthEntry {
  if (!payload.access_token || typeof payload.access_token !== "string") {
    throw new Error("OAuth token endpoint response did not include access_token");
  }
  const expiresAtMs =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Date.now() + payload.expires_in * 1000
      : undefined;
  return {
    resource: normalizeResourceKey(resourceUrl),
    resourceUri,
    accessToken: payload.access_token,
    tokenType: payload.token_type ?? "Bearer",
    refreshToken: payload.refresh_token ?? fallbackRefreshToken,
    expiresAtMs,
    tokenEndpoint,
    clientId,
    scope: payload.scope,
  };
}

/** Exchange an existing `refresh_token` for a fresh access token and update cache. */
export async function refreshOAuthToken(
  entry: CachedOAuthEntry,
  options: OAuthClientOptions = {},
): Promise<CachedOAuthEntry | undefined> {
  if (!entry.refreshToken || !entry.tokenEndpoint) return undefined;
  const fetchImpl = options.fetchImpl ?? fetch;
  const resourceUri = options.resource ?? entry.resourceUri;
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: entry.refreshToken,
  });
  if (entry.clientId) form.set("client_id", entry.clientId);
  if (resourceUri) form.set("resource", resourceUri);

  const res = await fetchImpl(entry.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form.toString(),
  });
  if (!res.ok) {
    return undefined;
  }
  const body = (await res.json()) as TokenEndpointResponse;
  const updated = parseTokenEntry(
    entry.resource,
    body,
    entry.tokenEndpoint,
    entry.clientId,
    entry.refreshToken,
    resourceUri,
  );
  saveCachedToken(updated, options.cachePath);
  return updated;
}

function defaultOpenBrowser(url: string): void {
  if (process.platform === "win32") {
    // Pass URL via env var to PowerShell Start-Process so cmd.exe never splits query params on '&'.
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Start-Process $env:LITEMCP_OAUTH_URL"],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, LITEMCP_OAUTH_URL: url },
      },
    );
    child.unref();
    return;
  }
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const res = await fetchImpl(registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "litemcp",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth dynamic client registration failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as { client_id?: unknown };
  if (typeof data.client_id !== "string" || !data.client_id) {
    throw new Error("OAuth registration endpoint did not return a valid client_id");
  }
  return data.client_id;
}

function statesMatch(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}

async function resolveOAuthClientId(
  metadata: OAuthServerMetadata,
  options: OAuthClientOptions,
  redirectUri: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  const explicit = options.clientId ?? process.env.LITEMCP_OAUTH_CLIENT_ID?.trim();
  if (explicit) return explicit;
  if (metadata.registrationEndpoint && redirectUri) {
    return registerDynamicClient(metadata.registrationEndpoint, redirectUri, fetchImpl);
  }
  if (metadata.clientIdMetadataDocumentSupported) {
    return options.cimdClientId ?? DEFAULT_CIMD_CLIENT_ID;
  }
  throw new Error(
    "No OAuth client ID provided and authorization server lacks dynamic client registration or CIMD (--oauth-client-id required).",
  );
}

/** Execute browser-based OAuth 2.1 Authorization Code + PKCE (`S256`) and cache the token. */
export async function authenticateWithBrowserPkce(
  resourceUrl: string,
  wwwAuthHeader: string | null | undefined,
  options: OAuthClientOptions = {},
): Promise<CachedOAuthEntry> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const openBrowser = options.openBrowser ?? defaultOpenBrowser;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const metadata = await discoverOAuthMetadata(resourceUrl, wwwAuthHeader, fetchImpl);
  const pkce = generatePkcePair();
  const state = randomBytes(24).toString("base64url");

  const callbackServer = createServer();
  let callbackReject: ((err: Error) => void) | undefined;
  let callbackTimer: NodeJS.Timeout | undefined;

  const callbackResult = new Promise<{ code: string }>((resolve, reject) => {
    callbackReject = reject;
    callbackServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const errParam = reqUrl.searchParams.get("error");
      if (errParam) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
        res.end(
          "<html><body><h3>Authentication denied. You may close this window.</h3></body></html>",
        );
        reject(new Error(`OAuth authorization failed: ${errParam}`));
        return;
      }
      const code = reqUrl.searchParams.get("code") ?? "";
      const returnedState = reqUrl.searchParams.get("state") ?? "";
      if (!code || !statesMatch(state, returnedState)) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
        res.end("<html><body><h3>Invalid OAuth state or missing code.</h3></body></html>");
        reject(new Error("OAuth callback returned missing code or mismatched state"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(
        "<html><body><h3>litemcp login complete. You may close this window.</h3></body></html>",
      );
      resolve({ code });
    });
  });

  await new Promise<void>((resolve, reject) => {
    callbackServer.once("error", reject);
    callbackServer.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const addr = callbackServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind loopback OAuth callback server");
    }
    const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
    const clientId = await resolveOAuthClientId(metadata, options, redirectUri, fetchImpl);
    const resourceParam = options.resource ?? metadata.resource;

    const authUrl = new URL(metadata.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", pkce.method);
    authUrl.searchParams.set("state", state);
    if (resourceParam) authUrl.searchParams.set("resource", resourceParam);
    const scope = options.scope ?? metadata.scope;
    if (scope) authUrl.searchParams.set("scope", scope);

    callbackTimer = setTimeout(() => {
      callbackReject?.(new Error(`OAuth browser authentication timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    log.info(`Open browser for OAuth login: ${authUrl.toString()}`);
    await openBrowser(authUrl.toString());

    const { code } = await callbackResult;

    const tokenForm = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: pkce.verifier,
    });
    if (resourceParam) tokenForm.set("resource", resourceParam);
    const tokenRes = await fetchImpl(metadata.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: tokenForm.toString(),
    });
    if (!tokenRes.ok) {
      throw new Error(`OAuth token exchange failed with HTTP ${tokenRes.status}`);
    }
    const tokenPayload = (await tokenRes.json()) as TokenEndpointResponse;
    const entry = parseTokenEntry(
      resourceUrl,
      tokenPayload,
      metadata.tokenEndpoint,
      clientId,
      undefined,
      resourceParam,
    );
    saveCachedToken(entry, options.cachePath);
    return entry;
  } finally {
    if (callbackTimer) clearTimeout(callbackTimer);
    callbackServer.close();
  }
}

interface DeviceAuthorizationResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
}

interface DeviceTokenErrorResponse {
  error?: string;
  error_description?: string;
}

/** Execute RFC 8628 OAuth 2.0 Device Authorization Grant for headless or SSH terminals. */
export async function authenticateWithDeviceCode(
  resourceUrl: string,
  wwwAuthHeader: string | null | undefined,
  options: OAuthClientOptions = {},
): Promise<CachedOAuthEntry> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const metadata = await discoverOAuthMetadata(resourceUrl, wwwAuthHeader, fetchImpl);
  if (!metadata.deviceAuthorizationEndpoint) {
    throw new Error("Authorization server does not expose a device_authorization_endpoint");
  }
  const clientId = await resolveOAuthClientId(metadata, options, undefined, fetchImpl);
  const resourceParam = options.resource ?? metadata.resource;
  const scope = options.scope ?? metadata.scope;

  const deviceForm = new URLSearchParams({ client_id: clientId });
  if (scope) deviceForm.set("scope", scope);
  if (resourceParam) deviceForm.set("resource", resourceParam);

  const authRes = await fetchImpl(metadata.deviceAuthorizationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: deviceForm.toString(),
  });
  if (!authRes.ok) {
    throw new Error(`OAuth device authorization failed with HTTP ${authRes.status}`);
  }
  const deviceData = (await authRes.json()) as DeviceAuthorizationResponse;
  if (!deviceData.device_code || !deviceData.verification_uri) {
    throw new Error("OAuth device authorization response missed device_code or verification_uri");
  }

  const promptTarget = deviceData.verification_uri_complete ?? deviceData.verification_uri;
  const codeNote = deviceData.user_code ? ` (code: ${deviceData.user_code})` : "";
  log.info(`Authorize device at ${promptTarget}${codeNote}`);

  const deadlineMs =
    Date.now() +
    Math.min(
      timeoutMs,
      typeof deviceData.expires_in === "number" && deviceData.expires_in > 0
        ? deviceData.expires_in * 1000
        : timeoutMs,
    );
  let intervalMs =
    (typeof deviceData.interval === "number" && deviceData.interval > 0
      ? deviceData.interval
      : DEFAULT_DEVICE_POLL_INTERVAL_S) * 1000;

  while (Date.now() < deadlineMs) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(intervalMs, deadlineMs - Date.now())),
    );
    const pollForm = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceData.device_code,
      client_id: clientId,
    });
    if (resourceParam) pollForm.set("resource", resourceParam);

    const tokenRes = await fetchImpl(metadata.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: pollForm.toString(),
    });
    const rawBody = (await tokenRes.json()) as TokenEndpointResponse & DeviceTokenErrorResponse;
    if (tokenRes.ok && rawBody.access_token) {
      const entry = parseTokenEntry(
        resourceUrl,
        rawBody,
        metadata.tokenEndpoint,
        clientId,
        undefined,
        resourceParam,
      );
      saveCachedToken(entry, options.cachePath);
      return entry;
    }
    if (rawBody.error === "authorization_pending") continue;
    if (rawBody.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    throw new Error(
      `OAuth device token polling failed: ${rawBody.error ?? `HTTP ${tokenRes.status}`}`,
    );
  }

  throw new Error(`OAuth device authentication timed out after ${timeoutMs}ms`);
}

/** Obtain a valid OAuth token from cache, refresh token grant, or interactive PKCE/device flow. */
export async function resolveOAuthToken(
  resourceUrl: string,
  wwwAuthHeader: string | null | undefined,
  options: OAuthClientOptions = {},
): Promise<CachedOAuthEntry> {
  const origin = normalizeResourceKey(resourceUrl);
  const inflight = inflightAuthByOrigin.get(origin);
  if (inflight) return inflight;

  const task = (async () => {
    const cached = getCachedToken(resourceUrl, options.cachePath);
    if (cached && !isTokenExpired(cached) && !wwwAuthHeader) {
      return cached;
    }
    if (cached?.refreshToken) {
      const refreshed = await refreshOAuthToken(cached, options);
      if (refreshed) return refreshed;
      clearCachedToken(resourceUrl, options.cachePath);
    }
    if (options.deviceCode) {
      return authenticateWithDeviceCode(resourceUrl, wwwAuthHeader, options);
    }
    return authenticateWithBrowserPkce(resourceUrl, wwwAuthHeader, options);
  })();

  inflightAuthByOrigin.set(origin, task);
  try {
    return await task;
  } finally {
    inflightAuthByOrigin.delete(origin);
  }
}
