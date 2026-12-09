import { strict as assert } from "node:assert";
import test from "node:test";
import type pg from "pg";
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
} from "../src/analytics/queries.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

const FROM = new Date("2026-12-01T00:00:00Z");
const TO = new Date("2026-12-08T00:00:00Z");
const f = (over: Partial<Filter> = {}): Filter => ({ env: "dev", from: FROM, to: TO, ...over });

async function id(
  pool: pg.Pool,
  table: "analytics_users" | "analytics_tools" | "analytics_clients",
  value: string,
): Promise<number> {
  const col = table === "analytics_users" ? "email" : "name";
  const r = await pool.query(
    `insert into ${table}(${col}) values ($1) on conflict (${col}) do update set ${col} = excluded.${col} returning id`,
    [value],
  );
  return r.rows[0].id as number;
}
async function row(
  pool: pg.Pool,
  r: {
    hour?: string;
    day?: string;
    env?: string;
    profile?: string;
    user: string;
    client?: string;
    tool: string;
    calls: number;
    errors?: number;
    req?: number;
  },
): Promise<void> {
  const u = await id(pool, "analytics_users", r.user);
  const c = await id(pool, "analytics_clients", r.client ?? "claude-code");
  const t = await id(pool, "analytics_tools", r.tool);
  const common = [r.env ?? "dev", r.profile ?? "core", u, c, t, r.calls, r.errors ?? 0, r.req ?? 0];
  if (r.day) {
    await pool.query(
      "insert into usage_daily(day, env, profile, user_id, client_id, tool_id, calls, errors, req_bytes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [r.day, ...common],
    );
  } else {
    await pool.query(
      "insert into usage_hourly(hour, env, profile, user_id, client_id, tool_id, calls, errors, req_bytes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [r.hour ?? "2026-12-02T10:00:00Z", ...common],
    );
  }
}

test(
  "top 10 per tool is capped at 10, ordered, ties broken by email, and a small tool lists all its users",
  skipWithoutDb,
  async () => {
    await withTestSchema(async (pool) => {
      for (let i = 1; i <= 12; i++)
        await row(pool, { user: `u${String(i).padStart(2, "0")}@x.com`, tool: "big", calls: i });
      await row(pool, { user: "b@x.com", tool: "small", calls: 5 });
      await row(pool, { user: "a@x.com", tool: "small", calls: 5 });
      await row(pool, { user: "c@x.com", tool: "small", calls: 1 });
      const res = await topUsersPerTool(pool, f());
      const big = res.find((r) => r.tool === "big");
      assert.equal(big?.users.length, 10);
      assert.deepEqual(
        big?.users.map((u) => u.calls),
        [12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
      );
      const small = res.find((r) => r.tool === "small");
      assert.deepEqual(
        small?.users.map((u) => u.email),
        ["a@x.com", "b@x.com", "c@x.com"],
      );
    });
  },
);

test("top users overall sums across tools", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { user: "a@x.com", tool: "t1", calls: 3 });
    await row(pool, { user: "a@x.com", tool: "t2", calls: 4 });
    await row(pool, { user: "b@x.com", tool: "t1", calls: 5 });
    assert.deepEqual(await topUsersOverall(pool, f()), [
      { email: "a@x.com", calls: 7 },
      { email: "b@x.com", calls: 5 },
    ]);
    assert.equal((await topUsersOverall(pool, f(), 1)).length, 1);
  });
});

test("env filtering: one env excludes the other, all sums both", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { env: "dev", user: "a@x.com", tool: "t", calls: 2 });
    await row(pool, { env: "prod", user: "a@x.com", tool: "t", calls: 3 });
    assert.deepEqual(
      (await callsPerTool(pool, f({ env: "dev" }))).map((r) => r.calls),
      [2],
    );
    assert.deepEqual(
      (await callsPerTool(pool, f({ env: "prod" }))).map((r) => r.calls),
      [3],
    );
    assert.deepEqual(
      (await callsPerTool(pool, f({ env: "all" }))).map((r) => r.calls),
      [5],
    );
    assert.equal((await getTotals(pool, f({ env: "all" }))).calls, 5);
  });
});

test("profile filter narrows results", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { profile: "core", user: "a@x.com", tool: "t", calls: 2 });
    await row(pool, { profile: "workspace", user: "a@x.com", tool: "w", calls: 7 });
    assert.deepEqual(
      (await callsPerTool(pool, f({ profile: "workspace" }))).map((r) => r.tool),
      ["w"],
    );
  });
});

test("time range excludes out-of-range hours and includes daily rows", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { hour: "2026-11-30T23:00:00Z", user: "a@x.com", tool: "t", calls: 100 });
    await row(pool, { hour: "2026-12-02T10:00:00Z", user: "a@x.com", tool: "t", calls: 1 });
    await row(pool, { day: "2026-12-03", user: "a@x.com", tool: "t", calls: 10 });
    await row(pool, { day: "2026-12-08", user: "a@x.com", tool: "t", calls: 1000 });
    assert.equal((await getTotals(pool, f())).calls, 11);
  });
});

test("totals, per-user-tool, client and client-by-tool views", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { user: "a@x.com", client: "claude-code", tool: "t1", calls: 3, errors: 1 });
    await row(pool, { user: "b@x.com", client: "opencode", tool: "t1", calls: 2 });
    await row(pool, { user: "b@x.com", client: "opencode", tool: "t2", calls: 4 });
    const totals = await getTotals(pool, f());
    assert.equal(totals.calls, 9);
    assert.equal(totals.errors, 1);
    assert.equal(totals.users, 2);
    assert.deepEqual(await callsPerClient(pool, f()), [
      { client: "opencode", calls: 6, users: 1 },
      { client: "claude-code", calls: 3, users: 1 },
    ]);
    const matrix = await clientToolMatrix(pool, f());
    assert.deepEqual(
      matrix.find((m) => m.client === "opencode" && m.tool === "t2"),
      { client: "opencode", tool: "t2", calls: 4 },
    );
    const ut = await callsPerUserTool(pool, f());
    assert.equal(ut.length, 3);
  });
});

test("an anonymous user is listed like any user and big byte sums come back as numbers", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await row(pool, { user: "(anonymous)", tool: "t", calls: 1, req: 3_000_000_000 });
    await row(pool, { user: "(anonymous)", tool: "t", calls: 1, req: 3_000_000_000, hour: "2026-12-03T10:00:00Z" });
    const top = await topUsersOverall(pool, f());
    assert.deepEqual(top, [{ email: "(anonymous)", calls: 2 }]);
    const r = await pool.query("select sum(req_bytes) s from usage_hourly");
    assert.equal(Number(r.rows[0].s), 6_000_000_000);
  });
});

test("logins over time and per user honour env and range", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const a = await id(pool, "analytics_users", "a@x.com");
    await pool.query(
      "insert into logins_daily(day, env, user_id, logins) values ('2026-12-02','dev',$1,2),('2026-12-03','dev',$1,1),('2026-12-03','prod',$1,5),('2026-11-01','dev',$1,9)",
      [a],
    );
    assert.deepEqual(await loginsOverTime(pool, f()), [
      { day: "2026-12-02", logins: 2 },
      { day: "2026-12-03", logins: 1 },
    ]);
    assert.deepEqual(await loginsPerUser(pool, f()), [{ email: "a@x.com", logins: 3, lastLogin: "2026-12-03" }]);
    assert.equal((await getTotals(pool, f({ env: "all" }))).logins, 8);
  });
});
