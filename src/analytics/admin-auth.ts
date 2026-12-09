import { createHmac, timingSafeEqual } from "node:crypto";
import { extractAuthIdentity } from "../auth/auth-manager.js";
import { renderSsoFailurePage, renderSsoPreflightPage } from "../auth/sso-callback-page.js";
import type { TokenResponse } from "../auth/types.js";
import { ssoRedirectUrl, type OAuthHttpResult } from "../oauth/mcp-oauth.js";
import { REGISTERED_SSO_REDIRECT_URI } from "../sso-public-callback.js";

const COOKIE = "tdei_admin";
const SESSION_MS = 8 * 60 * 60 * 1000;
const PENDING_MS = 10 * 60 * 1000;

interface CookiePayload {
  k: "p" | "s";
  e?: string;
  /** Admin path a pending sign-in belongs to, so only the server that started it finishes it. */
  b?: string;
  exp: number;
}

function sign(body: string, secret: string): string {
  return createHmac("sha256", `tdei-admin-v1\n${secret}`).update(body).digest("base64url");
}

function seal(payload: CookiePayload, secret: string, maxAgeMs: number, secure: boolean): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const flags = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (secure) flags.push("Secure");
  return `${COOKIE}=${body}.${sign(body, secret)}; ${flags.join("; ")}`;
}

function clearCookie(secure: boolean): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

function open(cookieHeader: string | undefined, secret: string, now: number): CookiePayload | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${COOKIE}=`)) continue;
    const raw = trimmed.slice(COOKIE.length + 1);
    const at = raw.lastIndexOf(".");
    if (at <= 0) return undefined;
    const body = raw.slice(0, at);
    const left = Buffer.from(raw.slice(at + 1));
    const right = Buffer.from(sign(body, secret));
    if (left.byteLength !== right.byteLength || !timingSafeEqual(left, right)) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as CookiePayload;
      return payload.exp > now ? payload : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Set-Cookie value for a signed admin session lasting 8 hours. */
export function signAdminSession(
  email: string,
  secret: string,
  scope: string,
  now = Date.now(),
  secure = false,
): string {
  return seal({ k: "s", e: email.trim().toLowerCase(), b: scope, exp: now + SESSION_MS }, secret, SESSION_MS, secure);
}

/**
 * The signed-in admin's lower-cased email, or undefined for a missing, tampered, expired or pending cookie,
 * or one signed in for a different server (`scope` is the admin path). Each environment has its own identity provider.
 */
export function readAdminSession(
  cookieHeader: string | undefined,
  secret: string,
  scope: string,
  now = Date.now(),
): string | undefined {
  const payload = open(cookieHeader, secret, now);
  return payload?.k === "s" && payload.b === scope ? payload.e : undefined;
}

/** True for a Host header that names this machine only (guards the local shared-login path against DNS rebinding). */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0];
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

/** Starts the browser SSO sign-in for the admin page: the same preflight page as an MCP client sign-in. */
export function adminLoginStart(input: {
  apiUrl: string;
  secret: string;
  secure: boolean;
  adminPath: string;
  now?: number;
}): OAuthHttpResult {
  const now = input.now ?? Date.now();
  return {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Set-Cookie": seal({ k: "p", b: input.adminPath, exp: now + PENDING_MS }, input.secret, PENDING_MS, input.secure),
    },
    body: renderSsoPreflightPage(
      ssoRedirectUrl(input.apiUrl),
      new URL("/health", REGISTERED_SSO_REDIRECT_URI).toString(),
    ),
  };
}

function failure(status: number, secure: boolean): OAuthHttpResult {
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Set-Cookie": clearCookie(secure),
    },
    body: renderSsoFailurePage("failed"),
  };
}

/**
 * Finishes an admin sign-in. Returns undefined unless the browser carries a pending admin cookie,
 * so the MCP client sign-in callback is never affected.
 */
export async function adminCallbackResult(input: {
  url: URL;
  cookieHeader: string | undefined;
  secret: string;
  secure: boolean;
  adminPath: string;
  exchangeCode: (code: string, state: string) => Promise<TokenResponse>;
  now?: number;
}): Promise<OAuthHttpResult | undefined> {
  const now = input.now ?? Date.now();
  const pending = open(input.cookieHeader, input.secret, now);
  if (pending?.k !== "p" || pending.b !== input.adminPath) return undefined;
  const code = input.url.searchParams.get("code")?.trim() ?? "";
  const state = input.url.searchParams.get("state")?.trim() ?? "";
  if (input.url.searchParams.get("error") || !code || !state) return failure(401, input.secure);
  try {
    const tokens = await input.exchangeCode(code, state);
    const email = extractAuthIdentity(tokens.access_token)?.email;
    if (!email) return failure(401, input.secure);
    return {
      status: 302,
      headers: {
        Location: input.adminPath,
        "Cache-Control": "no-store",
        "Set-Cookie": signAdminSession(email, input.secret, input.adminPath, now, input.secure),
      },
      body: "",
    };
  } catch {
    return failure(401, input.secure);
  }
}

export interface AdminIdentityDeps {
  secret: string;
  /** The admin path of this server; a session cookie must have been issued for it. */
  scope: string;
  /** Validates a bearer token and returns its email. */
  validateBearer: (bearer: string) => Promise<string | undefined>;
  /** The process-wide login's email on a non-gateway loopback server. */
  sharedEmail?: (() => string | undefined) | undefined;
}

/** Who is calling the admin page: session cookie first, then a validated bearer token, then the local shared login. */
export async function resolveAdminEmail(
  req: { cookieHeader?: string | undefined; authorization?: string | undefined },
  deps: AdminIdentityDeps,
): Promise<string | undefined> {
  const fromCookie = readAdminSession(req.cookieHeader, deps.secret, deps.scope);
  if (fromCookie) return fromCookie;
  const bearer = /^Bearer (.+)$/.exec((req.authorization ?? "").trim())?.[1]?.trim();
  if (bearer) {
    const email = (await deps.validateBearer(bearer))?.trim().toLowerCase();
    return email || undefined;
  }
  return deps.sharedEmail?.()?.trim().toLowerCase() || undefined;
}
