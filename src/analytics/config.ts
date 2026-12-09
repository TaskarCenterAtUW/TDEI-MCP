export interface AnalyticsConfig {
  databaseUrl?: string;
  flushMs: number;
  hourlyDays: number;
  retentionDays: number;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads the TDEI_ANALYTICS_* settings. Analytics stays off while no database URL is set. */
export function analyticsConfig(env: NodeJS.ProcessEnv = process.env): AnalyticsConfig {
  const databaseUrl = env.TDEI_ANALYTICS_DATABASE_URL?.trim();
  return {
    ...(databaseUrl ? { databaseUrl } : {}),
    flushMs: positiveInt(env.TDEI_ANALYTICS_FLUSH_MS, 10000),
    hourlyDays: positiveInt(env.TDEI_ANALYTICS_HOURLY_DAYS, 90),
    retentionDays: positiveInt(env.TDEI_ANALYTICS_RETENTION_DAYS, 730),
  };
}
