import type pg from "pg";
import { analyticsConfig, type AnalyticsConfig } from "./config.js";

const LOCK_KEY = 727001;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CompactionResult {
  rolledUpRows: number;
  deletedDailyRows: number;
}

/**
 * Rolls hourly rows older than the hourly window into daily rows, and deletes daily and login rows past
 * the retention window. Only one process runs it at a time (advisory lock); others return zeros.
 */
export async function compact(
  pool: pg.Pool,
  now: Date = new Date(),
  cfg: Pick<AnalyticsConfig, "hourlyDays" | "retentionDays"> = analyticsConfig(),
): Promise<CompactionResult> {
  const client = await pool.connect();
  try {
    const lock = await client.query("select pg_try_advisory_lock($1) as locked", [LOCK_KEY]);
    if (!lock.rows[0]?.locked) return { rolledUpRows: 0, deletedDailyRows: 0 };
    try {
      const hourlyCutoff = new Date(now.getTime() - cfg.hourlyDays * DAY_MS).toISOString();
      const retentionCutoff = new Date(now.getTime() - cfg.retentionDays * DAY_MS).toISOString().slice(0, 10);
      await client.query("begin");
      await client.query(
        `insert into usage_daily(day, env, profile, user_id, client_id, tool_id, calls, errors, req_bytes, resp_bytes)
         select (hour at time zone 'UTC')::date, env, profile, user_id, client_id, tool_id,
                sum(calls), sum(errors), sum(req_bytes), sum(resp_bytes)
         from usage_hourly where hour < $1
         group by 1, env, profile, user_id, client_id, tool_id
         on conflict (day, env, profile, user_id, client_id, tool_id) do update set
           calls = usage_daily.calls + excluded.calls,
           errors = usage_daily.errors + excluded.errors,
           req_bytes = usage_daily.req_bytes + excluded.req_bytes,
           resp_bytes = usage_daily.resp_bytes + excluded.resp_bytes`,
        [hourlyCutoff],
      );
      const rolled = await client.query("delete from usage_hourly where hour < $1", [hourlyCutoff]);
      const oldDaily = await client.query("delete from usage_daily where day < $1::date", [retentionCutoff]);
      const oldLogins = await client.query("delete from logins_daily where day < $1::date", [retentionCutoff]);
      await client.query("commit");
      return {
        rolledUpRows: rolled.rowCount ?? 0,
        deletedDailyRows: (oldDaily.rowCount ?? 0) + (oldLogins.rowCount ?? 0),
      };
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

/** Runs compaction shortly after start and then daily. Returns a stop function. */
export function startCompaction(pool: pg.Pool, log: (message: string) => void = () => {}): () => void {
  const run = (): void => {
    compact(pool).catch((error: unknown) =>
      log(`[analytics] compaction failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  const first = setTimeout(run, 60_000);
  const daily = setInterval(run, DAY_MS);
  first.unref();
  daily.unref();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}
