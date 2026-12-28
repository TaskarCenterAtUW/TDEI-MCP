import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import { getConfig, TDEI_SSO_CLIENT_ID } from "../config.js";
import { clearSharedSession, expiresAtForTokens, loadSharedSession, saveSharedSession } from "./shared-session.js";
import { preflightSsoLogin } from "./sso-preflight.js";
import { renderSsoErrorPage, renderSsoResultPage } from "./sso-callback-page.js";
import { RELAY_PID_NAME, RELAY_PORT, relayDir, suspendOnDemandRelay } from "../setup/relay.js";
import type {
  AuthStatus,
  SsoLoginOptions,
  SsoLoginStart,
  SsoLogoutOptions,
  SsoLogoutStart,
  TokenResponse,
  ValidateTokenOptions,
} from "./types.js";

const DEFAULT_TOKEN_LIFETIME_SECONDS = 29 * 60;
const REFRESH_SAFETY_WINDOW_MS = 2 * 60 * 1000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** How long to keep retrying a loopback bind after stopping our own relay. */
const BIND_RETRY_ATTEMPTS = 20;
const BIND_RETRY_INTERVAL_MS = 250;
/** How long to wait for a SIGTERM'd relay to actually release the port. */
const RELAY_STOP_WAIT_ATTEMPTS = 8;
const RELAY_STOP_WAIT_INTERVAL_MS = 250;
const DEFAULT_TOKEN_VALIDATION_TTL_MS = 60 * 1000;
const MAX_TOKEN_CACHE_ENTRIES = 1000;
const TOKEN_PROBE_TIMEOUT_MS = 5_000;

/**
 * In-flight validation probes, grouped by the shared validation cache. Several
 * tool calls arriving together with a not-yet-validated token share one
 * upstream probe instead of each sending their own.
 */
const inflightProbes = new WeakMap<Map<string, number>, Map<string, Promise<void>>>();
const MAX_CALLBACK_PARAM_LENGTH = 1024;
const MAX_AUTH_ERROR_DETAIL_LENGTH = 200;

const CALLBACK_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
} as const;

function isRelayPortConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EADDRINUSE"
  );
}

/**
 * One port probe with a single retry. The loopback port is handed from one
 * local server to the next (relay restarts, login listeners), and an HTTP
 * client can hold a pooled keep-alive socket to the previous holder: the
 * first request after a handover can fail on the dead socket while a fresh
 * connection succeeds. Retrying once tells a dead handover apart from a
 * genuinely absent holder.
 */
async function probePort(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the retry must observe the previous attempt
      return await fetch(url, { signal: AbortSignal.timeout(2000) });
    } catch (error) {
      if (attempt >= 1) throw error;
      // oxlint-disable-next-line no-await-in-loop -- back off before the single retry
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/**
 * Identify what is holding the loopback callback port after a bind conflict.
 * The detached SSO relay answers GET /health with its service name, while a
 * sibling in-process login listener answers GET / with a bare
 * `404 Not found`. Anything else (or nothing readable) is unknown.
 * Never throws: an unreadable holder is just "unknown".
 */
type PortHolder = "relay" | "sibling-login" | "unknown";

async function identifyPortHolder(port: number, host: string): Promise<PortHolder> {
  try {
    const health = await probePort(`http://${host}:${port}/health`);
    const body = (await health.text()).trim();
    if (health.ok && body.includes("tdei-mcp-sso-relay")) return "relay";
  } catch {
    // Not the relay (or not answering): fall through to the root probe.
  }
  try {
    const response = await probePort(`http://${host}:${port}/`);
    const body = (await response.text()).trim();
    if (response.status === 404 && body === "Not found") return "sibling-login";
  } catch {
    // Unreadable holder.
  }
  return "unknown";
}

/**
 * One loopback bind attempt. Resolves "bound" on success and "conflict" on
 * EADDRINUSE; any other listen error rejects. Safe to call again: a failed
 * server accepts another listen() call.
 */
function tryBindLoopback(listener: Server, port: number, host: string): Promise<"bound" | "conflict"> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      listener.off("listening", onListening);
      if (isRelayPortConflict(error)) {
        resolve("conflict");
        return;
      }
      reject(error);
    };
    const onListening = () => {
      listener.off("error", onError);
      resolve("bound");
    };
    listener.once("error", onError);
    listener.once("listening", onListening);
    listener.listen(port, host);
  });
}

/**
 * Stops the TDEI SSO relay previously started on this machine (by an
 * installer or an earlier on-demand start), if it is still running. The
 * relay records its pid next to the targets file; anything else holding the
 * loopback port is left alone. Waits briefly for the process to actually
 * exit, because a bind attempted the instant after SIGTERM still sees
 * EADDRINUSE.
 */
async function stopOwnRelay(): Promise<boolean> {
  let pid: number | undefined;
  try {
    pid = Number.parseInt(readFileSync(join(relayDir(homedir()), RELAY_PID_NAME), "utf-8").trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < RELAY_STOP_WAIT_ATTEMPTS; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each probe must observe the previous wait
    await new Promise((resolve) => setTimeout(resolve, RELAY_STOP_WAIT_INTERVAL_MS));
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
  }
  return false;
}

export function sanitizeAuthErrorDetail(raw: string, maxLength = MAX_AUTH_ERROR_DETAIL_LENGTH): string {
  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  // oxlint-disable-next-line eslint/no-control-regex -- intentional: strips control chars from untrusted error detail.
  const withoutControl = withoutTags.replace(/[\u0000-\u001f\u007f]+/g, " ");
  const collapsed = withoutControl.replace(/\s+/g, " ").trim();
  if (!collapsed) return "No additional error details provided";
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength)}...`;
}

export interface AuthIdentity {
  subject?: string;
  username?: string;
  email?: string;
  name?: string;
  roles: string[];
  groups: string[];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf-8");
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    if (payload && typeof payload === "object") return payload;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Extract non-sensitive identity claims (email, username, roles) from the SSO JWT. Never returns the token itself. */
export function extractAuthIdentity(token: string): AuthIdentity | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const roles = new Set<string>();
  const realmAccess = payload.realm_access as Record<string, unknown> | undefined;
  for (const role of stringArray(realmAccess?.roles)) roles.add(role);
  const resourceAccess = payload.resource_access as Record<string, unknown> | undefined;
  if (resourceAccess && typeof resourceAccess === "object") {
    for (const client of Object.values(resourceAccess)) {
      const clientRoles = stringArray((client as Record<string, unknown>)?.roles);
      for (const role of clientRoles) roles.add(role);
    }
  }
  for (const role of stringArray((payload as Record<string, unknown>).roles)) roles.add(role);
  const groups = [...stringArray(payload.groups), ...stringArray(payload.group_membership)];
  const username =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username
      : typeof payload.username === "string"
        ? payload.username
        : undefined;
  const email = typeof payload.email === "string" ? payload.email : undefined;
  const name = typeof payload.name === "string" ? payload.name : undefined;
  const subject = typeof payload.sub === "string" ? payload.sub : undefined;
  if (!username && !email && !subject && roles.size === 0 && groups.length === 0) return undefined;
  return {
    ...(subject ? { subject } : {}),
    ...(username ? { username } : {}),
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    roles: [...roles].sort(),
    groups,
  };
}

export function extractJwtExpirationMs(token: string): number | undefined {
  const payload = decodeJwtPayload(token);
  if (payload && typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0) {
    return payload.exp * 1000;
  }
  return undefined;
}

function isValidCallbackParam(value: string): boolean {
  // oxlint-disable-next-line eslint/no-control-regex -- intentional: rejects control chars in OAuth callback params.
  return value.length > 0 && value.length <= MAX_CALLBACK_PARAM_LENGTH && !/[\u0000-\u0020\u007f]/.test(value);
}

function safeEqualStrings(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf-8");
  const rightBuf = Buffer.from(right, "utf-8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function hashTokenCacheKey(apiUrl: string, token: string): string {
  return createHash("sha256").update(`${apiUrl}:${token}`).digest("hex");
}

interface PendingLogin extends SsoLoginStart {
  server: Server | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  expectedState?: string | undefined;
}

interface PendingLogout extends SsoLogoutStart {
  server: Server | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

function browserRedirectUri(override: string | undefined, fallback: URL): URL {
  const trimmed = override?.trim();
  if (!trimmed) return fallback;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("TDEI SSO redirect URI is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("TDEI SSO redirect URI must use http or https");
  }
  return url;
}

export class AuthManager {
  private accessToken: string | undefined;
  private refreshToken: string | undefined;
  private expiresAt: number | undefined;
  private tokenVersion = 0;
  private pendingLogin: PendingLogin | undefined;
  private pendingLogout: PendingLogout | undefined;
  private refreshPromise: Promise<void> | undefined;
  private loginExchangePromise: Promise<void> | undefined;
  private validatedUntil: number | undefined;

  getTokenVersion(): number {
    return this.tokenVersion;
  }

  /** Non-sensitive identity from the current JWT (email, username, roles). Never exposes the token. */
  getIdentity(): AuthIdentity | undefined {
    if (!this.accessToken) return undefined;
    return extractAuthIdentity(this.accessToken);
  }

  getStatus(): AuthStatus {
    const authenticated = this.hasUsableAccessToken();
    return {
      configured: Boolean(TDEI_SSO_CLIENT_ID && getConfig().ssoCallbackUrl),
      authenticated,
      state: authenticated
        ? "authenticated"
        : this.pendingLogin
          ? "login_pending"
          : this.pendingLogout
            ? "logout_pending"
            : "signed_out",
      loginMethod: "sso",
      expiresAt: this.expiresAt,
    };
  }

  async startSsoLogin(options?: SsoLoginOptions): Promise<SsoLoginStart> {
    if (this.pendingLogin) return this.publicLogin(this.pendingLogin);
    if (this.pendingLogout) {
      const reject = this.pendingLogout.reject;
      this.finishPendingLogout();
      reject(new Error("TDEI SSO logout cancelled by a new login"));
    }

    const expectedState = options?.state?.trim();
    if (expectedState !== undefined && !isValidCallbackParam(expectedState)) {
      throw new Error("TDEI SSO state parameter is invalid");
    }

    const callbackUrl = new URL(getConfig().ssoCallbackUrl);
    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    void completion.catch(() => undefined);

    // Build and preflight the browser URL before binding a loopback port, so a
    // rejected redirect_uri fails without leaving a listener behind.
    const redirectUri = browserRedirectUri(options?.redirectUri, callbackUrl);
    const loginUrl = new URL("/api/v1/sso-redirect", `${getConfig().authApiUrl}/`);
    loginUrl.searchParams.set("redirect_uri", redirectUri.toString());
    loginUrl.searchParams.set("client_id", TDEI_SSO_CLIENT_ID);
    if (expectedState) {
      loginUrl.searchParams.set("state", expectedState);
    }

    if (options?.preflight) {
      const rejection = await preflightSsoLogin(loginUrl.toString(), {
        redirectUri: redirectUri.toString(),
        clientId: TDEI_SSO_CLIENT_ID,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      if (rejection) throw new Error(rejection);
    }

    // The stdio transport needs its own loopback listener; an HTTP server
    // that already serves /auth/callback on its own port opts out so SSO
    // login never holds a second port (and can never EADDRINUSE against a
    // parallel process). Completion then arrives via completeSsoLogin().
    let server: Server | undefined;
    if (options?.bindCallbackListener ?? true) {
      const listener = createServer(async (request, response) => {
        const requestUrl = new URL(request.url ?? "/", callbackUrl.origin);

        if (request.method !== "GET" || requestUrl.pathname !== callbackUrl.pathname) {
          response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
          response.end("Not found");
          return;
        }

        const secFetchSite = request.headers["sec-fetch-site"];
        const secFetchMode = request.headers["sec-fetch-mode"];
        if (secFetchSite === "cross-site" && secFetchMode && secFetchMode !== "navigate") {
          response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
          response.end("Forbidden cross-site callback request");
          return;
        }

        try {
          await this.completeSsoLogin(requestUrl.toString());

          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
          response.end(renderSsoResultPage("login"));
        } catch (error) {
          const loginError = error instanceof Error ? error : new Error(String(error));
          response.writeHead(401, { "Content-Type": "text/html; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
          response.end(
            renderSsoErrorPage("Sign-in could not be completed", `${sanitizeAuthErrorDetail(loginError.message)}.`),
          );
        }
      });

      // Bind the loopback listener, retrying while our own just-stopped relay
      // releases the port: a bind attempted the instant after SIGTERM still
      // sees EADDRINUSE, so one immediate retry flakes. A foreign holder
      // fails fast instead — waiting cannot free a port held by another
      // backend such as TDEI-Orchestrator.
      let resumeRelay: (() => void) | undefined;
      const bindLoopback = async (): Promise<void> => {
        const port = Number(callbackUrl.port);
        const host = callbackUrl.hostname;
        if ((await tryBindLoopback(listener, port, host)) === "bound") return;
        // First attempt hit EADDRINUSE: borrow the port from the on-demand
        // service, or replace our own stale relay when the pid file names it,
        // then poll until the port frees up.
        if (port === RELAY_PORT) resumeRelay = suspendOnDemandRelay(homedir());
        if (!resumeRelay && !(await stopOwnRelay()))
          throw Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" });
        for (let attempt = 0; attempt < BIND_RETRY_ATTEMPTS; attempt += 1) {
          // oxlint-disable-next-line no-await-in-loop -- each attempt must observe the previous wait
          await new Promise((resolve) => setTimeout(resolve, BIND_RETRY_INTERVAL_MS));
          // oxlint-disable-next-line no-await-in-loop -- attempts are sequential by design
          if ((await tryBindLoopback(listener, port, host)) === "bound") return;
        }
        throw Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" });
      };

      let holder: PortHolder = "unknown";
      try {
        await bindLoopback();
        // Hand the port back once this login closes its listener.
        if (resumeRelay) listener.once("close", resumeRelay);
      } catch (error) {
        resumeRelay?.();
        if (!isRelayPortConflict(error)) throw error;
        // The port is still held after our own relay was given time to exit
        // (or no pid file named it at all). Name the actual holder so the
        // user stops the right process instead of retrying blindly.
        holder = await identifyPortHolder(Number(callbackUrl.port), callbackUrl.hostname);
        let holding: string;
        if (holder === "relay") {
          holding =
            " The TDEI SSO relay is still holding the shared Keycloak redirect port 127.0.0.1:8765 (its pid file is stale or it was started by another install, so this login could not stop it). Stop it (`pkill -f sso-callback-relay.cjs`) or wait for its 10-minute idle exit, then start the sign-in again. (Holders: check `lsof -nP -iTCP:8765`.)";
        } else if (holder === "sibling-login") {
          holding =
            " Another TDEI sign-in (for example from VS Code, Cursor, or another chat) is already waiting on the shared Keycloak redirect port 127.0.0.1:8765. Finish that sign-in in its browser window first, then start the sign-in again here — it will reuse the shared login without opening a browser. Only one TDEI login can hold the port at a time and each pending login times out after 5 minutes. (Holders: check `lsof -nP -iTCP:8765`.)";
        } else {
          holding =
            " Another process already holds the shared Keycloak redirect port 127.0.0.1:8765 (check `lsof -nP -iTCP:8765`): it may be the TDEI SSO relay (it exits after 10 minutes idle — wait or stop it), another TDEI login in progress, or a different local backend such as TDEI-Orchestrator, which must bind 8765 itself during its own login. Stop that process (or wait for the idle relay to exit), then start the sign-in again.";
        }
        throw new Error(
          `Unable to start TDEI SSO callback server at ${callbackUrl.origin}: ${error instanceof Error ? error.message : String(error)}.${holding}`,
          { cause: error },
        );
      }
      server = listener;
    }

    const timeout = setTimeout(() => {
      const error = new Error("TDEI SSO login timed out");
      const reject = this.pendingLogin?.reject;
      this.finishPendingLogin();
      reject?.(error);
    }, LOGIN_TIMEOUT_MS);
    timeout.unref();

    this.pendingLogin = {
      loginUrl: loginUrl.toString(),
      callbackUrl: callbackUrl.toString(),
      completion,
      ...(expectedState ? { state: expectedState, expectedState } : {}),
      server,
      resolve: resolveCompletion,
      reject: rejectCompletion,
      timeout,
    };
    return this.publicLogin(this.pendingLogin);
  }

  async completeSsoLogin(callback: string): Promise<void> {
    const pending = this.pendingLogin;
    if (!pending) throw new Error("No TDEI SSO login is pending");

    const expected = new URL(getConfig().ssoCallbackUrl);
    const received = new URL(callback);
    if (received.origin !== expected.origin || received.pathname !== expected.pathname) {
      throw new Error("TDEI SSO callback URL does not match the configured callback");
    }

    const providerError = received.searchParams.get("error");
    if (providerError) throw new Error(`TDEI SSO failed: ${sanitizeAuthErrorDetail(providerError)}`);
    const code = received.searchParams.get("code")?.trim() ?? "";
    const state = received.searchParams.get("state")?.trim() ?? "";
    if (!code || !state) throw new Error("TDEI SSO callback is missing code or state");
    if (!isValidCallbackParam(code) || !isValidCallbackParam(state)) {
      throw new Error("TDEI SSO callback contains invalid code or state parameter");
    }
    if (pending.expectedState && !safeEqualStrings(state, pending.expectedState)) {
      throw new Error("TDEI SSO callback state mismatch");
    }

    if (this.loginExchangePromise) return this.loginExchangePromise;
    this.loginExchangePromise = this.requestTokens(
      "/api/v1/sso-login",
      { code, state, clientId: TDEI_SSO_CLIENT_ID },
      "TDEI SSO login",
    )
      .then((tokens) => {
        this.storeTokens(tokens);
        this.finishPendingLogin();
        pending.resolve();
      })
      .catch((error: unknown) => {
        const loginError = error instanceof Error ? error : new Error(String(error));
        this.finishPendingLogin();
        pending.reject(loginError);
        throw loginError;
      })
      .finally(() => {
        this.loginExchangePromise = undefined;
      });
    return this.loginExchangePromise;
  }

  /** Finish a pending logout after the browser returns to the callback. */
  completeSsoLogout(callback: string): void {
    const pending = this.pendingLogout;
    if (!pending) throw new Error("No TDEI SSO logout is pending");

    const expected = new URL(getConfig().ssoCallbackUrl);
    const received = new URL(callback);
    if (received.origin !== expected.origin || received.pathname !== expected.pathname) {
      throw new Error("TDEI SSO callback URL does not match the configured callback");
    }

    const providerError = received.searchParams.get("error");
    this.finishPendingLogout();
    if (providerError) {
      const error = new Error(`TDEI SSO logout failed: ${sanitizeAuthErrorDetail(providerError)}`);
      pending.reject(error);
      throw error;
    }
    pending.resolve();
  }

  async getAccessToken(): Promise<string> {
    if (this.hasUsableAccessToken()) {
      return this.accessToken!;
    }
    if (this.refreshToken) {
      try {
        await this.refresh();
        return this.accessToken!;
      } catch (error) {
        console.error("[auth] token refresh failed:", error instanceof Error ? error.message : String(error));
        this.clearTokens();
      }
    }
    throw new Error("TDEI_SSO_REQUIRED");
  }

  /** Seed a Bearer received over HTTP. Internal: use injectAccessToken(). */
  seedInjectedToken(token: string, expiresInSeconds?: number): void {
    this.accessToken = token;
    this.refreshToken = undefined;
    this.validatedUntil = undefined;
    this.tokenVersion += 1;
    if (typeof expiresInSeconds === "number" && expiresInSeconds >= 0) {
      this.expiresAt = Date.now() + expiresInSeconds * 1000;
      return;
    }
    const jwtExpirationMs = extractJwtExpirationMs(token);
    this.expiresAt = jwtExpirationMs ?? Date.now() + DEFAULT_TOKEN_LIFETIME_SECONDS * 1000;
  }

  /**
   * Export the current session tokens when the login is still usable.
   * Lets a sibling MCP server sharing the same Keycloak auth server reuse
   * this login instead of forcing another browser SSO roundtrip.
   */
  exportSessionTokens(): TokenResponse | undefined {
    if (!this.hasUsableAccessToken()) return undefined;
    const tokens: TokenResponse = { access_token: this.accessToken! };
    if (this.refreshToken) tokens.refresh_token = this.refreshToken;
    if (this.expiresAt) {
      const seconds = Math.floor((this.expiresAt - Date.now()) / 1000);
      if (seconds > 0) tokens.expires_in = seconds;
    }
    return tokens;
  }

  /**
   * Adopt the shared persisted login for this auth server when it still
   * validates server-side. Returns true when this session is authenticated
   * afterwards (either it already was, or the shared tokens were adopted).
   * Never throws: any failure means "fall back to the SSO redirect".
   */
  async restoreSharedSession(fetchImpl?: typeof fetch): Promise<boolean> {
    if (this.hasUsableAccessToken()) return true;
    const apiUrl = getConfig().authApiUrl;
    const shared = loadSharedSession(apiUrl);
    if (!shared) return false;
    this.accessToken = shared.access_token;
    this.refreshToken = shared.refresh_token ?? this.refreshToken;
    this.validatedUntil = undefined;
    this.expiresAt = expiresAtForTokens(shared);
    try {
      await this.validateToken(fetchImpl ? { fetchImpl } : undefined);
      this.tokenVersion += 1;
      return true;
    } catch {
      this.clearTokens();
      clearSharedSession(apiUrl);
      return false;
    }
  }

  /**
   * Stateless validation for an injected Bearer: local expiry check first
   * (never attempts refresh — the server holds no refresh_token), then one
   * lightweight TDEI probe (cached for up to ttlMs). Throws TDEI_TOKEN_EXPIRED / TDEI_TOKEN_INVALID.
   */
  async validateToken(options?: typeof fetch | ValidateTokenOptions): Promise<void> {
    if (!this.hasUsableAccessToken()) {
      throw new Error("TDEI_TOKEN_EXPIRED");
    }
    const resolvedOptions: ValidateTokenOptions =
      typeof options === "function" ? { fetchImpl: options } : (options ?? {});
    const fetchImpl = resolvedOptions.fetchImpl ?? fetch;
    const ttlMs = resolvedOptions.ttlMs ?? DEFAULT_TOKEN_VALIDATION_TTL_MS;
    const apiUrl = getConfig().authApiUrl;
    const now = Date.now();
    const cacheKey =
      resolvedOptions.cache && this.accessToken ? hashTokenCacheKey(apiUrl, this.accessToken) : undefined;

    if (this.validatedUntil && now < this.validatedUntil) {
      return;
    }
    if (cacheKey && resolvedOptions.cache) {
      const cachedUntil = resolvedOptions.cache.get(cacheKey);
      if (cachedUntil !== undefined) {
        if (now < cachedUntil) {
          this.validatedUntil = cachedUntil;
          return;
        }
        resolvedOptions.cache.delete(cacheKey);
      }
    }

    const token = this.accessToken;
    const probe = async (): Promise<void> => {
      let response: Response;
      try {
        // One row is enough to prove the token is accepted; the body is discarded.
        const probeUrl = new URL("/api/v1/project-groups", `${apiUrl}/`);
        probeUrl.searchParams.set("page_no", "1");
        probeUrl.searchParams.set("page_size", "1");
        response = await fetchImpl(probeUrl, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TOKEN_PROBE_TIMEOUT_MS),
        });
      } catch {
        throw new Error("TDEI_TOKEN_INVALID");
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return;
      // Only a 2xx proves the token. 401/403 mean it is bad; 5xx means TDEI could
      // not check it right now (retry), and anything else is not a confirmation.
      if (response.status >= 500) throw new Error("TDEI_UPSTREAM_UNAVAILABLE");
      throw new Error("TDEI_TOKEN_INVALID");
    };

    // Concurrent validations of the same token share one probe. The entry is
    // removed when it settles, so a failure is never reused by later requests.
    let pending: Promise<void>;
    const sharedCache = resolvedOptions.cache;
    if (cacheKey && sharedCache) {
      let inflight = inflightProbes.get(sharedCache);
      if (!inflight) {
        inflight = new Map();
        inflightProbes.set(sharedCache, inflight);
      }
      const existing = inflight.get(cacheKey);
      if (existing) {
        pending = existing;
      } else {
        pending = probe().finally(() => inflight.delete(cacheKey));
        inflight.set(cacheKey, pending);
      }
    } else {
      pending = probe();
    }
    await pending;

    if (ttlMs > 0) {
      const maxValidUntil = this.expiresAt
        ? Math.min(now + ttlMs, this.expiresAt - REFRESH_SAFETY_WINDOW_MS)
        : now + ttlMs;
      if (maxValidUntil > now) {
        this.validatedUntil = maxValidUntil;
        if (cacheKey && resolvedOptions.cache) {
          if (resolvedOptions.cache.size >= MAX_TOKEN_CACHE_ENTRIES) {
            const oldestKey = resolvedOptions.cache.keys().next().value;
            if (oldestKey !== undefined) resolvedOptions.cache.delete(oldestKey);
          }
          resolvedOptions.cache.set(cacheKey, maxValidUntil);
        }
      }
    }
  }

  async logout(options?: SsoLogoutOptions): Promise<SsoLogoutStart> {
    if (this.pendingLogout) return this.publicLogout(this.pendingLogout);

    if (this.pendingLogin) {
      const reject = this.pendingLogin.reject;
      this.finishPendingLogin();
      reject(new Error("TDEI SSO login cancelled"));
    }
    this.clearTokens();
    clearSharedSession(getConfig().authApiUrl);

    const callbackUrl = new URL(getConfig().ssoCallbackUrl);
    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    void completion.catch(() => undefined);

    const server: Server | undefined =
      (options?.bindCallbackListener ?? true)
        ? await new Promise<Server>((resolve, reject) => {
            const listener = createServer((request, response) => {
              const requestUrl = new URL(request.url ?? "/", callbackUrl.origin);

              if (request.method !== "GET" || requestUrl.pathname !== callbackUrl.pathname) {
                response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
                response.end("Not found");
                return;
              }

              const providerError = requestUrl.searchParams.get("error");
              this.finishPendingLogout();
              if (providerError) {
                const error = new Error(`TDEI SSO logout failed: ${sanitizeAuthErrorDetail(providerError)}`);
                rejectCompletion(error);
                response.writeHead(401, { "Content-Type": "text/plain; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
                response.end(sanitizeAuthErrorDetail(error.message));
                return;
              }

              resolveCompletion();
              response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...CALLBACK_SECURITY_HEADERS });
              response.end(renderSsoResultPage("logout"));
            });

            const onError = (error: Error) => {
              listener.off("listening", onListening);
              listener.close();
              reject(error);
            };
            const onListening = () => {
              listener.off("error", onError);
              resolve(listener);
            };
            listener.once("error", onError);
            listener.once("listening", onListening);
            listener.listen(Number(callbackUrl.port), callbackUrl.hostname);
          }).catch((error: unknown) => {
            throw new Error(
              `Unable to start TDEI SSO logout callback server at ${callbackUrl.origin}: ${error instanceof Error ? error.message : String(error)}`,
            );
          })
        : undefined;

    const logoutUrl = new URL("/api/v1/sso-logout", `${getConfig().authApiUrl}/`);
    logoutUrl.searchParams.set("redirect_uri", browserRedirectUri(options?.redirectUri, callbackUrl).toString());
    logoutUrl.searchParams.set("client_id", TDEI_SSO_CLIENT_ID);

    const timeout = setTimeout(() => {
      const error = new Error("TDEI SSO logout timed out");
      const reject = this.pendingLogout?.reject;
      this.finishPendingLogout();
      reject?.(error);
    }, LOGIN_TIMEOUT_MS);
    timeout.unref();

    this.pendingLogout = {
      logoutUrl: logoutUrl.toString(),
      callbackUrl: callbackUrl.toString(),
      completion,
      server,
      resolve: resolveCompletion,
      reject: rejectCompletion,
      timeout,
    };
    return this.publicLogout(this.pendingLogout);
  }

  private refresh(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.refreshToken) return Promise.reject(new Error("No refresh token available"));

    this.refreshPromise = this.requestTokens(
      "/api/v1/refresh-token",
      { refreshToken: this.refreshToken, clientId: TDEI_SSO_CLIENT_ID },
      "TDEI token refresh",
    )
      .then((tokens) => {
        this.storeTokens(tokens);
        console.error("[auth] token refresh successful");
      })
      .finally(() => {
        this.refreshPromise = undefined;
      });
    return this.refreshPromise;
  }

  /** Exchange a Keycloak code without storing it on this process. */
  async exchangeSsoCode(code: string, state: string): Promise<TokenResponse> {
    if (!isValidCallbackParam(code) || !isValidCallbackParam(state)) {
      throw new Error("TDEI SSO callback contains invalid code or state parameter");
    }
    return this.requestTokens("/api/v1/sso-login", { code, state, clientId: TDEI_SSO_CLIENT_ID }, "TDEI SSO login");
  }

  /** Refresh a TDEI token the client presented, without using this process's session. */
  async refreshExternalToken(refreshToken: string): Promise<TokenResponse> {
    // oxlint-disable-next-line eslint/no-control-regex -- intentional: rejects control chars in presented tokens.
    if (!refreshToken || refreshToken.length > 8192 || /[\u0000-\u0020\u007f]/.test(refreshToken)) {
      throw new Error("TDEI refresh token is invalid");
    }
    return this.requestTokens(
      "/api/v1/refresh-token",
      { refreshToken, clientId: TDEI_SSO_CLIENT_ID },
      "TDEI token refresh",
    );
  }

  private async requestTokens(path: string, body: unknown, action: string): Promise<TokenResponse> {
    const response = await fetch(new URL(path, `${getConfig().authApiUrl}/`), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const details = sanitizeAuthErrorDetail(await response.text());
      console.error(`[auth] ${action} failed with status ${response.status}`);
      throw new Error(
        response.status === 401
          ? `${action} failed: invalid or expired authorization response`
          : `${action} failed with status ${response.status}: ${details}`,
      );
    }
    const tokens = (await response.json()) as TokenResponse;
    if (!tokens?.access_token) throw new Error(`${action} did not return an access token`);
    return tokens;
  }

  private storeTokens(tokens: TokenResponse): void {
    this.accessToken = tokens.access_token;
    this.refreshToken = tokens.refresh_token ?? this.refreshToken;
    this.validatedUntil = undefined;
    this.tokenVersion += 1;
    if (typeof tokens.expires_in === "number" && tokens.expires_in > 0) {
      this.expiresAt = Date.now() + tokens.expires_in * 1000;
    } else {
      const jwtExpirationMs = extractJwtExpirationMs(tokens.access_token);
      this.expiresAt = jwtExpirationMs ?? Date.now() + DEFAULT_TOKEN_LIFETIME_SECONDS * 1000;
    }
    // Persist so sibling MCP servers on the same Keycloak auth server can
    // adopt this login instead of forcing another browser SSO roundtrip.
    saveSharedSession(getConfig().authApiUrl, tokens, this.expiresAt);
  }

  private hasUsableAccessToken(): boolean {
    return Boolean(this.accessToken && this.expiresAt && Date.now() < this.expiresAt - REFRESH_SAFETY_WINDOW_MS);
  }

  private publicLogin(login: PendingLogin): SsoLoginStart {
    return {
      loginUrl: login.loginUrl,
      callbackUrl: login.callbackUrl,
      completion: login.completion,
      ...(login.state ? { state: login.state } : {}),
    };
  }

  private publicLogout(logout: PendingLogout): SsoLogoutStart {
    return { logoutUrl: logout.logoutUrl, callbackUrl: logout.callbackUrl, completion: logout.completion };
  }

  private finishPendingLogin(): void {
    const pending = this.pendingLogin;
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingLogin = undefined;
    pending.server?.close();
  }

  private finishPendingLogout(): void {
    const pending = this.pendingLogout;
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingLogout = undefined;
    pending.server?.close();
  }

  private clearTokens(): void {
    this.accessToken = undefined;
    this.refreshToken = undefined;
    this.expiresAt = undefined;
    this.validatedUntil = undefined;
  }
}

export function injectAccessToken(token: string, expiresInSeconds?: number): AuthManager {
  if (!token) throw new Error("TDEI_TOKEN_INVALID");
  const manager = new AuthManager();
  manager.seedInjectedToken(token, expiresInSeconds);
  return manager;
}

export const authManager = new AuthManager();
