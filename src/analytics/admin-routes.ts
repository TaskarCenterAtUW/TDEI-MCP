import type { IncomingMessage, ServerResponse } from "node:http";
import type pg from "pg";
import { adminLoginStart } from "./admin-auth.js";
import { renderAdminPage, type AdminSummary } from "./admin-page.js";
import {
  callsPerClient,
  callsPerTool,
  callsPerUserTool,
  clientToolMatrix,
  getTotals,
  loginsOverTime,
  loginsPerUser,
  topUsersOverall,
  topUsersPerTool,
  type Filter,
} from "./queries.js";
import { grantRole, hasRole, listRoles, revokeRole } from "./roles.js";

export interface AdminContext {
  pool: pg.Pool | undefined;
  /** Path prefix the admin page is served under, for example `/admin` or `/tdei-core-dev/admin`. */
  adminBase: string;
  /** The environment this server belongs to; the default filter. */
  serverEnv: string;
  secret: string;
  /** TDEI auth API base used to start the browser sign-in. */
  apiUrl: string;
  secure: boolean;
  resolveEmail: (req: IncomingMessage) => Promise<string | undefined>;
  /** Receives one entry per role grant or revoke. Defaults to a JSON line on stderr. */
  audit?: (entry: Record<string, unknown>) => void;
}

const ENVS = ["dev", "stage", "prod"];
const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const NOTICES: Record<string, string> = {
  granted: "Role granted.",
  revoked: "Role revoked.",
  last_admin: "Not revoked: that is the last all-environments admin.",
};

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  };
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    ...headers({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    }),
  });
  res.end(body);
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, headers({ "Content-Type": "application/json" }));
  res.end(JSON.stringify(data));
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, headers({ Location: location }));
  res.end();
}

function dateOnly(value: string | null): Date | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

interface Parsed {
  filter: Filter;
  fromStr: string;
  toStr: string;
}

/** env, profile and an inclusive from/to day range (default: the last 7 days including today). */
function parseFilter(url: URL, serverEnv: string): Parsed | { error: string } {
  const env = url.searchParams.get("env") ?? serverEnv;
  if (![...ENVS, "all"].includes(env)) return { error: "env must be dev, stage, prod or all" };
  const profile = url.searchParams.get("profile") || undefined;
  if (profile && !["core", "workspace"].includes(profile)) return { error: "profile must be core or workspace" };
  const today = new Date().toISOString().slice(0, 10);
  const toStr = url.searchParams.get("to") || today;
  const defaultFrom = new Date(Date.parse(`${toStr}T00:00:00Z`) - 6 * 86400000);
  const fromStr =
    url.searchParams.get("from") ||
    (Number.isNaN(defaultFrom.getTime()) ? today : defaultFrom.toISOString().slice(0, 10));
  const from = dateOnly(fromStr);
  const toDay = dateOnly(toStr);
  if (!from || !toDay) return { error: "from and to must be YYYY-MM-DD" };
  const to = new Date(toDay.getTime() + 86400000);
  if (to <= from) return { error: "to must not be before from" };
  return { filter: { env, ...(profile ? { profile } : {}), from, to }, fromStr, toStr };
}

async function loadSummary(pool: pg.Pool, f: Filter): Promise<AdminSummary> {
  const [totals, perTool, topPerTool, topOverall, userTools, perClient, clientTool, overTime, perUser] =
    await Promise.all([
      getTotals(pool, f),
      callsPerTool(pool, f),
      topUsersPerTool(pool, f),
      topUsersOverall(pool, f),
      callsPerUserTool(pool, f),
      callsPerClient(pool, f),
      clientToolMatrix(pool, f),
      loginsOverTime(pool, f),
      loginsPerUser(pool, f),
    ]);
  return {
    totals,
    perTool,
    topPerTool,
    topOverall,
    userTools,
    perClient,
    clientTool,
    loginsOverTime: overTime,
    loginsPerUser: perUser,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8192) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string") return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** The pool is configured but a query failed (unreachable DB, missing tables, ...).
 * Answer 503 carrying the database's own message instead of letting http.ts turn
 * it into an opaque 500, and log it so the container logs show what happened. */
function storeUnavailable(res: ServerResponse, isApi: boolean, error: unknown): true {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[analytics] admin store unavailable: ${detail}`);
  if (isApi) {
    json(res, 503, { code: "ANALYTICS_STORE_UNAVAILABLE", message: `Analytics store is unavailable: ${detail}` });
  } else {
    const safe = detail.replace(/[<>&"]/g, "");
    html(
      res,
      503,
      `<!doctype html><title>Analytics unavailable</title><p>Analytics store is unavailable: ${safe}</p><p>Check the DB_HOST, DB_USER, DB_PASSWORD and DB_NAME settings and the gateway logs, then reload.</p>`,
    );
  }
  return true;
}

/** Serves everything under `ctx.adminBase`. Returns false for any other path. */
export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AdminContext,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== ctx.adminBase && !url.pathname.startsWith(`${ctx.adminBase}/`)) return false;
  const sub = url.pathname.slice(ctx.adminBase.length).replace(/\/+$/, "");
  const isApi = sub.startsWith("/api/");
  const method = req.method ?? "GET";

  if (method === "GET" && sub === "/login") {
    const result = adminLoginStart({
      apiUrl: ctx.apiUrl,
      secret: ctx.secret,
      secure: ctx.secure,
      adminPath: ctx.adminBase,
    });
    res.writeHead(result.status, headers(result.headers));
    res.end(result.body);
    return true;
  }
  if (method === "POST" && !sameOrigin(req)) {
    json(res, 403, { code: "TDEI_ORIGIN_FORBIDDEN", message: "Origin not allowed." });
    return true;
  }
  const pool = ctx.pool;
  if (!pool) {
    if (isApi) json(res, 503, { code: "ANALYTICS_NOT_CONFIGURED", message: "Analytics is not configured." });
    else
      html(
        res,
        503,
        "<!doctype html><title>TDEI MCP usage</title><p>Analytics is not configured: set DB_HOST, DB_USER, DB_PASSWORD and DB_NAME.</p>",
      );
    return true;
  }
  try {
    const email = await ctx.resolveEmail(req);
    if (!email) {
      if (isApi) json(res, 401, { code: "TDEI_SSO_REQUIRED", message: "Sign in to continue." });
      else redirect(res, `${ctx.adminBase}/login`);
      return true;
    }

    const forbidden = (): true => {
      if (isApi) json(res, 403, { code: "FORBIDDEN", message: "You are not an admin for this scope." });
      else html(res, 403, "<!doctype html><title>Forbidden</title><p>You are not an admin for this environment.</p>");
      return true;
    };

    if (sub.startsWith("/api/roles") || (method === "POST" && sub.startsWith("/api/roles"))) {
      if (!(await hasRole(pool, email, "admin", "*"))) return forbidden();
      if (method === "GET" && sub === "/api/roles") {
        json(res, 200, await listRoles(pool));
        return true;
      }
      if (method === "POST" && (sub === "/api/roles/grant" || sub === "/api/roles/revoke")) {
        let body: Record<string, unknown> = {};
        const asForm = !(req.headers["content-type"] ?? "").includes("json");
        try {
          const text = await readBody(req);
          body = asForm ? Object.fromEntries(new URLSearchParams(text)) : (JSON.parse(text) as Record<string, unknown>);
        } catch {
          json(res, 400, { code: "BAD_REQUEST", message: "Invalid request body." });
          return true;
        }
        const target = String(body.email ?? "")
          .trim()
          .toLowerCase();
        const env = String(body.env ?? "");
        if (!EMAIL.test(target) || ![...ENVS, "*"].includes(env)) {
          json(res, 400, {
            code: "BAD_REQUEST",
            message: "A valid email and environment (dev, stage, prod or *) are required.",
          });
          return true;
        }
        const done = (notice: string, status: number, payload: unknown): void => {
          if (asForm) redirect(res, `${ctx.adminBase}?notice=${notice}`);
          else json(res, status, payload);
        };
        const audit = (action: string, outcome: string): void =>
          (ctx.audit ?? ((entry) => console.error(JSON.stringify(entry))))({
            event: "analytics_role_change",
            at: new Date().toISOString(),
            action,
            actor: email,
            target,
            env,
            outcome,
          });
        if (sub.endsWith("/grant")) {
          await grantRole(pool, { email: target, role: "admin", env, grantedBy: email });
          audit("grant", "ok");
          done("granted", 200, { ok: true });
        } else {
          try {
            await revokeRole(pool, { email: target, role: "admin", env });
            audit("revoke", "ok");
            done("revoked", 200, { ok: true });
          } catch (error) {
            if (error instanceof Error && error.message === "LAST_ADMIN") {
              audit("revoke", "last_admin");
              done("last_admin", 409, {
                code: "LAST_ADMIN",
                message: "Cannot revoke the last all-environments admin.",
              });
            } else throw error;
          }
        }
        return true;
      }
      json(res, 404, { code: "NOT_FOUND", message: "Unknown admin route." });
      return true;
    }

    const parsed = parseFilter(url, ctx.serverEnv);
    if ("error" in parsed) {
      if (isApi) json(res, 400, { code: "BAD_REQUEST", message: parsed.error });
      else html(res, 400, `<!doctype html><title>Bad request</title><p>${parsed.error.replace(/[<>&]/g, "")}</p>`);
      return true;
    }
    if (!(await hasRole(pool, email, "admin", parsed.filter.env === "all" ? "*" : parsed.filter.env)))
      return forbidden();

    if (method === "GET" && sub === "/api/summary") {
      json(res, 200, await loadSummary(pool, parsed.filter));
      return true;
    }
    if (method === "GET" && sub === "/api/user-tools") {
      json(res, 200, await callsPerUserTool(pool, parsed.filter));
      return true;
    }
    if (method === "GET" && sub === "") {
      const canManageRoles = await hasRole(pool, email, "admin", "*");
      html(
        res,
        200,
        renderAdminPage({
          summary: await loadSummary(pool, parsed.filter),
          filter: { env: parsed.filter.env, profile: parsed.filter.profile, from: parsed.fromStr, to: parsed.toStr },
          adminBase: ctx.adminBase,
          email,
          canManageRoles,
          roles: canManageRoles ? await listRoles(pool) : [],
          notice: NOTICES[url.searchParams.get("notice") ?? ""],
        }),
      );
      return true;
    }
    json(res, 404, { code: "NOT_FOUND", message: "Unknown admin route." });
    return true;
  } catch (error) {
    return storeUnavailable(res, isApi, error);
  }
}
