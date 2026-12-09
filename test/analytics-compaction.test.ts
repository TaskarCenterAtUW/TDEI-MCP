import { strict as assert } from "node:assert";
import test from "node:test";
import type pg from "pg";
import { compact } from "../src/analytics/compaction.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

const NOW = new Date("2026-12-09T12:00:00Z");
const cfg = { flushMs: 10000, hourlyDays: 90, retentionDays: 730 };

async function seed(pool: pg.Pool): Promise<void> {
  await pool.query("insert into analytics_users(email) values ('a@x.com')");
  await pool.query("insert into analytics_tools(name) values ('t')");
  await pool.query("insert into analytics_clients(name) values ('c')");
}
async function hourly(pool: pg.Pool, hour: string, calls: number, env = "dev"): Promise<void> {
  await pool.query(
    "insert into usage_hourly(hour, env, profile, user_id, client_id, tool_id, calls, errors, req_bytes, resp_bytes) values ($1, $2, 'core', 1, 1, 1, $3, 1, 10, 20)",
    [hour, env, calls],
  );
}
async function grandTotal(pool: pg.Pool): Promise<{ calls: number; errors: number; req: number; resp: number }> {
  const r = await pool.query(
    `select sum(calls) calls, sum(errors) errors, sum(req_bytes) req, sum(resp_bytes) resp
     from (select calls, errors, req_bytes, resp_bytes from usage_hourly
           union all select calls, errors, req_bytes, resp_bytes from usage_daily) u`,
  );
  const row = r.rows[0];
  return { calls: Number(row.calls), errors: Number(row.errors), req: Number(row.req), resp: Number(row.resp) };
}

test("old hourly rows are summed into one daily row and removed; recent rows stay", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await hourly(pool, "2026-08-01T01:00:00Z", 3);
    await hourly(pool, "2026-08-01T05:00:00Z", 4);
    await hourly(pool, "2026-11-29T05:00:00Z", 5);
    const before = await grandTotal(pool);
    const result = await compact(pool, NOW, cfg);
    assert.equal(result.rolledUpRows, 2);
    const daily = await pool.query(
      "select to_char(day,'YYYY-MM-DD') d, calls, errors, req_bytes, resp_bytes from usage_daily",
    );
    assert.equal(daily.rowCount, 1);
    assert.equal(daily.rows[0].d, "2026-08-01");
    assert.equal(Number(daily.rows[0].calls), 7);
    assert.equal(Number(daily.rows[0].errors), 2);
    assert.equal(Number(daily.rows[0].req_bytes), 20);
    assert.equal(Number(daily.rows[0].resp_bytes), 40);
    const left = await pool.query("select calls from usage_hourly");
    assert.deepEqual(
      left.rows.map((r) => Number(r.calls)),
      [5],
    );
    assert.deepEqual(await grandTotal(pool), before);
  });
});

test("env stays separate when rolling up", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await hourly(pool, "2026-08-01T01:00:00Z", 3, "dev");
    await hourly(pool, "2026-08-01T01:00:00Z", 4, "prod");
    await compact(pool, NOW, cfg);
    const daily = await pool.query("select env, calls from usage_daily order by env");
    assert.deepEqual(
      daily.rows.map((r) => [r.env, Number(r.calls)]),
      [
        ["dev", 3],
        ["prod", 4],
      ],
    );
  });
});

test("running compaction twice does not double count", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await hourly(pool, "2026-08-01T01:00:00Z", 3);
    await compact(pool, NOW, cfg);
    const once = await grandTotal(pool);
    const second = await compact(pool, NOW, cfg);
    assert.deepEqual(second, { rolledUpRows: 0, deletedDailyRows: 0 });
    assert.deepEqual(await grandTotal(pool), once);
  });
});

test("a day split across runs is merged into the same daily row", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await hourly(pool, "2026-09-10T01:00:00Z", 1);
    await hourly(pool, "2026-09-10T20:00:00Z", 2);
    await compact(pool, new Date("2026-12-09T12:00:00Z"), cfg); // cutoff 2026-09-10T12:00Z: only 01:00 rolls up
    await compact(pool, new Date("2026-12-10T23:00:00Z"), cfg); // now the 20:00 row rolls up too
    const daily = await pool.query("select calls from usage_daily");
    assert.equal(daily.rowCount, 1);
    assert.equal(Number(daily.rows[0].calls), 3);
  });
});

test("daily and login rows past the retention window are deleted", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await pool.query(
      "insert into usage_daily(day, env, profile, user_id, client_id, tool_id, calls) values ('2024-01-01','dev','core',1,1,1,9), ('2026-12-01','dev','core',1,1,1,1)",
    );
    await pool.query(
      "insert into logins_daily(day, env, user_id, logins) values ('2024-01-01','dev',1,2), ('2026-12-01','dev',1,1)",
    );
    const result = await compact(pool, NOW, cfg);
    assert.equal(result.deletedDailyRows, 2);
    const daily = await pool.query("select calls from usage_daily");
    assert.deepEqual(
      daily.rows.map((r) => Number(r.calls)),
      [1],
    );
    const logins = await pool.query("select logins from logins_daily");
    assert.deepEqual(
      logins.rows.map((r) => Number(r.logins)),
      [1],
    );
  });
});

test("while another process holds the lock nothing changes", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seed(pool);
    await hourly(pool, "2026-08-01T01:00:00Z", 3);
    const holder = await pool.connect();
    try {
      await holder.query("select pg_advisory_lock(727001)");
      assert.deepEqual(await compact(pool, NOW, cfg), { rolledUpRows: 0, deletedDailyRows: 0 });
      assert.equal((await pool.query("select 1 from usage_hourly")).rowCount, 1);
    } finally {
      await holder.query("select pg_advisory_unlock(727001)");
      holder.release();
    }
  });
});
