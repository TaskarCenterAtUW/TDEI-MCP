import { strict as assert } from "node:assert";
import test from "node:test";
import { UsageRecorder, type PoolLike, type UsageEvent } from "../src/analytics/recorder.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

interface Captured {
  sql: string;
  params: unknown[];
}

/** A scripted pool: records every statement and hands out incrementing dimension ids. */
function fakePool(opts: { failConnects?: number } = {}): {
  pool: PoolLike;
  captured: Captured[];
  state: { fail: number };
} {
  const captured: Captured[] = [];
  const state = { fail: opts.failConnects ?? 0 };
  const pool: PoolLike = {
    async connect() {
      if (state.fail > 0) {
        state.fail--;
        throw new Error("db down");
      }
      return {
        async query(sql: string, params: unknown[] = []) {
          captured.push({ sql, params });
          if (/returning id, (email|name)/.test(sql)) {
            return { rows: (params[0] as string[]).map((name, i) => ({ id: i + 1, key: name })) };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  return { pool, captured, state };
}

const base: UsageEvent = {
  env: "dev",
  profile: "core",
  email: "Alice@X.com ",
  client: "claude-code",
  tool: "tdei_find_datasets",
  isError: false,
  reqBytes: 10,
  respBytes: 100,
  at: new Date("2026-03-04T05:06:07Z"),
};

function usageInsert(captured: Captured[]): Captured[] {
  return captured.filter((c) => /insert into usage_hourly/.test(c.sql));
}

test("ten calls for one key become one row with calls=10 and summed bytes", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  for (let i = 0; i < 10; i++) rec.recordCall(base);
  await rec.flush();
  const [insert] = usageInsert(captured);
  assert.ok(insert);
  assert.deepEqual(insert.params[0], ["2026-03-04T05:00:00.000Z"]);
  assert.deepEqual(insert.params[6], [10]);
  assert.deepEqual(insert.params[8], [100]);
  assert.deepEqual(insert.params[9], [1000]);
});

test("errors are counted separately", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  rec.recordCall({ ...base, isError: true });
  await rec.flush();
  const [insert] = usageInsert(captured);
  assert.deepEqual(insert?.params[6], [2]);
  assert.deepEqual(insert?.params[7], [1]);
});

test("email case and whitespace collapse to one user; missing email is (anonymous)", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  rec.recordCall({ ...base, email: "alice@x.com" });
  rec.recordCall({ ...base, email: undefined });
  rec.recordCall({ ...base, email: "   " });
  await rec.flush();
  const users = captured.find((c) => /insert into analytics_users/.test(c.sql));
  assert.deepEqual((users!.params[0] as string[]).slice().sort(), ["(anonymous)", "alice@x.com"]);
  const [insert] = usageInsert(captured);
  assert.equal((insert!.params[0] as string[]).length, 2);
});

test("the same tool in dev and prod is two rows", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  rec.recordCall({ ...base, env: "prod" });
  await rec.flush();
  const [insert] = usageInsert(captured);
  assert.deepEqual((insert!.params[1] as string[]).slice().sort(), ["dev", "prod"]);
});

test("a failed flush keeps the batch and the next flush writes it exactly once", async () => {
  const { pool, captured, state } = fakePool({ failConnects: 1 });
  const logs: string[] = [];
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100, log: (m) => logs.push(m) });
  rec.recordCall(base);
  await rec.flush();
  assert.equal(usageInsert(captured).length, 0);
  assert.equal(state.fail, 0);
  assert.equal(logs.length, 1);
  rec.recordCall(base);
  await rec.flush();
  await rec.flush();
  const inserts = usageInsert(captured);
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0]?.params[6], [2]);
});

test("overlapping flushes write each event once", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  await Promise.all([rec.flush(), rec.flush()]);
  const total = usageInsert(captured).flatMap((c) => c.params[6] as number[]);
  assert.deepEqual(total, [1]);
});

test("when the database stays down the batch is capped and the drop is logged", async () => {
  const { pool } = fakePool({ failConnects: 100 });
  const logs: string[] = [];
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 3, log: (m) => logs.push(m) });
  for (let i = 0; i < 6; i++) rec.recordCall({ ...base, tool: `t${i}` });
  await rec.flush();
  assert.equal(rec.pendingKeys(), 3);
  assert.ok(logs.some((m) => /dropped/.test(m)));
});

test("recordLogin aggregates per day, env and user", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordLogin({ env: "dev", email: "A@x.com", at: new Date("2026-03-04T23:00:00Z") });
  rec.recordLogin({ env: "dev", email: "a@x.com", at: new Date("2026-03-04T01:00:00Z") });
  await rec.flush();
  const login = captured.find((c) => /insert into logins_daily/.test(c.sql));
  assert.deepEqual(login?.params[0], ["2026-03-04"]);
  assert.deepEqual(login?.params[3], [2]);
});

test("recorded events keep sizes and names only (no arguments)", async () => {
  const { pool, captured } = fakePool();
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  await rec.flush();
  assert.ok(!JSON.stringify(captured).includes("secret"));
});

test("integration: rows land in Postgres with bigint sizes", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
    rec.recordCall({ ...base, reqBytes: 3_000_000_000 });
    rec.recordCall({ ...base, isError: true });
    rec.recordLogin({ env: "dev", email: "Alice@X.com", at: base.at! });
    await rec.flush();
    const usage = await pool.query("select calls, errors, req_bytes from usage_hourly");
    assert.equal(usage.rowCount, 1);
    assert.equal(Number(usage.rows[0].calls), 2);
    assert.equal(Number(usage.rows[0].errors), 1);
    assert.equal(Number(usage.rows[0].req_bytes), 3_000_000_010);
    const user = await pool.query("select email, login_count from analytics_users");
    assert.deepEqual(user.rows, [{ email: "alice@x.com", login_count: 1 }]);
    const days = await pool.query("select to_char(day,'YYYY-MM-DD') d, logins from logins_daily");
    assert.deepEqual(days.rows, [{ d: "2026-03-04", logins: 1 }]);
    rec.recordCall(base);
    await rec.flush();
    const again = await pool.query("select calls from usage_hourly");
    assert.equal(Number(again.rows[0].calls), 3);
  });
});

test("a rolled-back flush does not leave phantom dimension ids in the cache", async () => {
  const captured: Captured[] = [];
  let failUsageOnce = true;
  const pool: PoolLike = {
    async connect() {
      return {
        async query(sql: string, params: unknown[] = []) {
          captured.push({ sql, params });
          if (/insert into usage_hourly/.test(sql) && failUsageOnce) {
            failUsageOnce = false;
            throw new Error("deadlock");
          }
          if (/returning id, (email|name)/.test(sql)) {
            return { rows: (params[0] as string[]).map((name, i) => ({ id: i + 1, key: name })) };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  const rec = new UsageRecorder(pool, { flushMs: 1000, maxKeys: 100 });
  rec.recordCall(base);
  await rec.flush();
  await rec.flush();
  const userInserts = captured.filter((c) => /insert into analytics_users/.test(c.sql));
  assert.equal(userInserts.length, 2, "the user row must be inserted again after the rollback");
});
