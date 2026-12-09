import { randomBytes } from "node:crypto";
import pg from "pg";
import { runMigrations } from "../../src/analytics/db.js";

export const TEST_DB_URL = process.env.TDEI_ANALYTICS_TEST_DATABASE_URL;
export const skipWithoutDb = { skip: TEST_DB_URL ? false : "TDEI_ANALYTICS_TEST_DATABASE_URL is not set" };

/** Runs `fn` against a fresh, migrated, throwaway schema and drops it afterwards. */
export async function withTestSchema(fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  if (!TEST_DB_URL) throw new Error("TDEI_ANALYTICS_TEST_DATABASE_URL is not set");
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: TEST_DB_URL, max: 1 });
  await admin.query(`create schema ${schema}`);
  const pool = new pg.Pool({ connectionString: TEST_DB_URL, options: `-c search_path=${schema}`, max: 4 });
  try {
    await runMigrations(pool);
    await fn(pool);
  } finally {
    await pool.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}
