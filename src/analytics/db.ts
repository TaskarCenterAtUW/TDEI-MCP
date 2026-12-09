import pg from "pg";
import { MIGRATIONS } from "./migrations.js";

const pools = new Map<string, pg.Pool>();

/** One lazily created pool per connection string and SSL mode. */
export function getPool(url: string, ssl = false): pg.Pool {
  const key = `${url}|ssl=${ssl}`;
  let pool = pools.get(key);
  if (!pool) {
    // Managed Postgres (for example Azure) rejects unencrypted connections;
    // verification is off because the gateway ships no CA bundle for the
    // server certificate. Traffic is still encrypted in transit.
    pool = new pg.Pool({ connectionString: url, max: 4, ...(ssl ? { ssl: { rejectUnauthorized: false } } : {}) });
    // An idle-client error must never crash the gateway.
    pool.on("error", () => {});
    pools.set(key, pool);
  }
  return pool;
}

/** Applies every pending migration, each in its own transaction. Safe to call repeatedly. */
export async function runMigrations(pool: pg.Pool): Promise<void> {
  await pool.query("create table if not exists analytics_migrations (name text primary key)");
  for (const migration of MIGRATIONS) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(727000)");
      const done = await client.query("select 1 from analytics_migrations where name = $1", [migration.name]);
      if (done.rowCount === 0) {
        await client.query(migration.sql);
        await client.query("insert into analytics_migrations(name) values ($1)", [migration.name]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

export async function closeAnalyticsDb(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map((pool) => pool.end()));
}
