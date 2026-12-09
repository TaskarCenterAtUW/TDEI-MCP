import { strict as assert } from "node:assert";
import test from "node:test";
import { analyticsConfig } from "../src/analytics/config.js";
import { runMigrations } from "../src/analytics/db.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

test("analyticsConfig defaults", () => {
  const cfg = analyticsConfig({});
  assert.equal(cfg.databaseUrl, undefined);
  assert.equal(cfg.flushMs, 10000);
  assert.equal(cfg.hourlyDays, 90);
  assert.equal(cfg.retentionDays, 730);
});

test("analyticsConfig falls back on invalid numbers and reads the url", () => {
  const cfg = analyticsConfig({
    TDEI_ANALYTICS_DATABASE_URL: " postgres://x/y ",
    TDEI_ANALYTICS_FLUSH_MS: "abc",
    TDEI_ANALYTICS_HOURLY_DAYS: "-5",
    TDEI_ANALYTICS_RETENTION_DAYS: "30",
  });
  assert.equal(cfg.databaseUrl, "postgres://x/y");
  assert.equal(cfg.flushMs, 10000);
  assert.equal(cfg.hourlyDays, 90);
  assert.equal(cfg.retentionDays, 30);
});

test("migrations are idempotent and seed exactly one admin", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await runMigrations(pool);
    const roles = await pool.query("select user_email, role, env from roles");
    assert.deepEqual(roles.rows, [{ user_email: "pradeepcgudipati@gmail.com", role: "admin", env: "*" }]);
  });
});

test("usage_hourly primary key rejects a duplicate key", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await pool.query("insert into analytics_users(email) values ('a@x.com')");
    await pool.query("insert into analytics_tools(name) values ('t')");
    await pool.query("insert into analytics_clients(name) values ('c')");
    const insert =
      "insert into usage_hourly(hour, env, profile, user_id, client_id, tool_id, calls) values ('2026-01-01T00:00:00Z', 'dev', 'core', 1, 1, 1, 1)";
    await pool.query(insert);
    await assert.rejects(pool.query(insert), /duplicate key/);
  });
});
