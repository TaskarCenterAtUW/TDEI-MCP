import { strict as assert } from "node:assert";
import test from "node:test";
import { adminEnabled, analyticsConfig } from "../src/analytics/config.js";
import { runMigrations } from "../src/analytics/db.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

test("analyticsConfig defaults", () => {
  const cfg = analyticsConfig({});
  assert.equal(cfg.databaseUrl, undefined);
  assert.equal(cfg.dbSsl, false);
  assert.equal(cfg.flushMs, 10000);
  assert.equal(cfg.hourlyDays, 90);
  assert.equal(cfg.retentionDays, 730);
});

test("analyticsConfig falls back on invalid numbers and reads the DB_* settings", () => {
  const cfg = analyticsConfig({
    DB_HOST: " h ",
    DB_USER: "u",
    DB_PASSWORD: "p",
    DB_NAME: "d",
    TDEI_ANALYTICS_FLUSH_MS: "abc",
    TDEI_ANALYTICS_HOURLY_DAYS: "-5",
    TDEI_ANALYTICS_RETENTION_DAYS: "30",
  });
  assert.equal(cfg.databaseUrl, "postgres://u:p@h:5432/d");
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

test("analyticsConfig builds the url from DB_* settings and encodes the password", () => {
  const cfg = analyticsConfig({
    DB_HOST: "db.example.com",
    DB_PORT: "5433",
    DB_USER: "app user",
    DB_PASSWORD: "p@ss:w/rd#1",
    DB_NAME: "tdei_mcp_db",
  });
  assert.equal(cfg.databaseUrl, "postgres://app%20user:p%40ss%3Aw%2Frd%231@db.example.com:5433/tdei_mcp_db");
});

test("analyticsConfig reads TDEI_ANALYTICS_DB_SSL", () => {
  assert.equal(analyticsConfig({}).dbSsl, false);
  for (const v of ["1", "true", "TRUE", "yes", "on", "require", " Require "]) {
    assert.equal(analyticsConfig({ TDEI_ANALYTICS_DB_SSL: v }).dbSsl, true, v);
  }
  for (const v of ["0", "false", "no", "", "bogus"]) {
    assert.equal(analyticsConfig({ TDEI_ANALYTICS_DB_SSL: v }).dbSsl, false, v);
  }
});

test("analyticsConfig: port defaults to 5432 and a partial DB_* set is ignored", () => {
  const base = { DB_HOST: "h", DB_USER: "u", DB_PASSWORD: "p", DB_NAME: "d" };
  assert.equal(analyticsConfig(base).databaseUrl, "postgres://u:p@h:5432/d");
  assert.equal(analyticsConfig({ DB_HOST: "h", DB_USER: "u" }).databaseUrl, undefined);
});

test("analyticsConfig: TDEI_ANALYTICS_ENABLED=false turns analytics off even with a complete DB_* set", () => {
  const base = { DB_HOST: "h", DB_USER: "u", DB_PASSWORD: "p", DB_NAME: "d" };
  for (const v of ["0", "false", "FALSE", "no", "off", " Off "]) {
    assert.equal(analyticsConfig({ ...base, TDEI_ANALYTICS_ENABLED: v }).databaseUrl, undefined, v);
  }
  // Explicit enable (and unset, for local/other deploys) keeps the DB_*-driven behavior.
  assert.equal(analyticsConfig({ ...base, TDEI_ANALYTICS_ENABLED: "true" }).databaseUrl, "postgres://u:p@h:5432/d");
});

test("adminEnabled: defaults on; explicit false-values turn /admin off", () => {
  assert.equal(adminEnabled({}), true);
  assert.equal(adminEnabled({ TDEI_ADMIN_ENABLED: "true" }), true);
  for (const v of ["0", "false", "FALSE", "no", "off", " Off "]) {
    assert.equal(adminEnabled({ TDEI_ADMIN_ENABLED: v }), false, v);
  }
});

test("analyticsConfig ignores connection-string variables; only DB_* turns analytics on", () => {
  assert.equal(analyticsConfig({ DATABASE_URL: "postgres://x@y/z" }).databaseUrl, undefined);
});
