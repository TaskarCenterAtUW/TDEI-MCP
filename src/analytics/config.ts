export interface AnalyticsConfig {
  databaseUrl?: string;
  /** Encrypt the Postgres connection (managed servers like Azure enforce it). Off by default for local Postgres. */
  dbSsl: boolean;
  flushMs: number;
  hourlyDays: number;
  retentionDays: number;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** postgres:// URL from DB_HOST, DB_USER, DB_PASSWORD, DB_NAME and optional DB_PORT; undefined unless all four are set. */
function urlFromDbSettings(env: NodeJS.ProcessEnv): string | undefined {
  const host = env.DB_HOST?.trim();
  const user = env.DB_USER?.trim();
  const password = env.DB_PASSWORD;
  const name = env.DB_NAME?.trim();
  if (!host || !user || !password || !name) return undefined;
  const port = env.DB_PORT?.trim() || "5432";
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(name)}`;
}

function sslEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on|require)$/i.test((value ?? "").trim());
}

function explicitlyDisabled(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v !== undefined && v !== "" && ["0", "false", "no", "off"].includes(v);
}

/**
 * Whether the /admin UI is served at all. Defaults on (local/other deploys and tests);
 * TDEI_ADMIN_ENABLED=false turns it completely off — the route is not registered and
 * requests fall through to 404. The admin modules are lazy-loaded by http.ts and
 * excluded from the published package, so they must stay unreachable while this is off.
 * Only the /admin UI is gated: console/container logging and any OTEL instrumentation
 * are intentionally NOT gated by this or by TDEI_ANALYTICS_ENABLED.
 */
export function adminEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !explicitlyDisabled(env.TDEI_ADMIN_ENABLED);
}

/**
 * Reads the analytics settings. The database comes from DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME.
 * Analytics stays off until host, user, password and name are all set. Set TDEI_ANALYTICS_DB_SSL=true
 * when the server enforces encrypted connections (for example Azure Database for PostgreSQL).
 * TDEI_ANALYTICS_ENABLED=false is a kill switch: analytics (recorder, compaction, /admin) stays off
 * even when DB_* are set. Unset (or true) keeps the DB_*-driven behavior for local/other deploys.
 * Logging/OTEL is not gated by this switch.
 */
export function analyticsConfig(env: NodeJS.ProcessEnv = process.env): AnalyticsConfig {
  const databaseUrl = explicitlyDisabled(env.TDEI_ANALYTICS_ENABLED) ? undefined : urlFromDbSettings(env);
  return {
    ...(databaseUrl ? { databaseUrl } : {}),
    dbSsl: sslEnabled(env.TDEI_ANALYTICS_DB_SSL),
    flushMs: positiveInt(env.TDEI_ANALYTICS_FLUSH_MS, 10000),
    hourlyDays: positiveInt(env.TDEI_ANALYTICS_HOURLY_DAYS, 90),
    retentionDays: positiveInt(env.TDEI_ANALYTICS_RETENTION_DAYS, 730),
  };
}
