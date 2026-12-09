import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type pg from "pg";
import { renderAdminPage, type AdminSummary } from "../src/analytics/admin-page.js";
import { handleAdminRequest } from "../src/analytics/admin-routes.js";
import { grantRole } from "../src/analytics/roles.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

const SEED_ADMIN = "pradeepcgudipati@gmail.com";

async function serve(
  pool: pg.Pool | undefined,
  audit?: (entry: Record<string, unknown>) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    handleAdminRequest(req, res, {
      pool,
      adminBase: "/admin",
      serverEnv: "dev",
      secret: "s".repeat(40),
      apiUrl: "https://api-dev.tdei.us",
      secure: false,
      ...(audit ? { audit } : {}),
      resolveEmail: async (r) => {
        const v = r.headers["x-test-email"];
        return typeof v === "string" ? v : undefined;
      },
    })
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      })
      .catch(() => {
        res.statusCode = 500;
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const get = (url: string, email?: string) =>
  fetch(url, { redirect: "manual", headers: email ? { "x-test-email": email } : {} });

async function seedUsage(pool: pg.Pool): Promise<void> {
  await pool.query("insert into analytics_users(email) values ('a@x.com'), ('b@x.com')");
  await pool.query("insert into analytics_tools(name) values ('t1')");
  await pool.query("insert into analytics_clients(name) values ('opencode')");
  const day = new Date().toISOString().slice(0, 13) + ":00:00Z";
  await pool.query(
    "insert into usage_hourly(hour, env, profile, user_id, client_id, tool_id, calls) values ($1,'dev','core',1,1,1,4), ($1,'dev','core',2,1,1,2), ($1,'prod','core',1,1,1,100)",
    [day],
  );
}

test("without a database the admin page answers 503", async () => {
  const s = await serve(undefined);
  try {
    assert.equal((await get(`${s.url}/admin`, SEED_ADMIN)).status, 503);
    assert.equal((await get(`${s.url}/admin/api/summary`, SEED_ADMIN)).status, 503);
  } finally {
    await s.close();
  }
});

test("a failing store answers 503 with its own message instead of throwing", async () => {
  const failing = {
    query: async () => {
      throw new Error("connect ETIMEDOUT 10.0.0.1:5432");
    },
  } as unknown as pg.Pool;
  const s = await serve(failing);
  try {
    const page = await get(`${s.url}/admin`, SEED_ADMIN);
    assert.equal(page.status, 503);
    assert.match(await page.text(), /Analytics store is unavailable/);
    const api = await get(`${s.url}/admin/api/summary`, SEED_ADMIN);
    assert.equal(api.status, 503);
    assert.equal(((await api.json()) as { code: string }).code, "ANALYTICS_STORE_UNAVAILABLE");
  } finally {
    await s.close();
  }
});

test("anonymous browsers go to sign-in and API callers get 401; non-admins get 403", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const s = await serve(pool);
    try {
      const page = await get(`${s.url}/admin`);
      assert.equal(page.status, 302);
      assert.equal(page.headers.get("location"), "/admin/login");
      assert.equal((await get(`${s.url}/admin/api/summary`)).status, 401);
      assert.equal((await get(`${s.url}/admin`, "nobody@x.com")).status, 403);
      assert.equal((await get(`${s.url}/admin/api/summary`, "nobody@x.com")).status, 403);
    } finally {
      await s.close();
    }
  });
});

test("a dev-scoped admin reads dev only; an all-env admin reads everything", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seedUsage(pool);
    await grantRole(pool, { email: "dev@x.com", role: "admin", env: "dev", grantedBy: SEED_ADMIN });
    const s = await serve(pool);
    try {
      assert.equal((await get(`${s.url}/admin/api/summary?env=dev`, "dev@x.com")).status, 200);
      assert.equal((await get(`${s.url}/admin/api/summary?env=prod`, "dev@x.com")).status, 403);
      assert.equal((await get(`${s.url}/admin/api/summary?env=all`, "dev@x.com")).status, 403);
      assert.equal((await get(`${s.url}/admin/api/summary?env=prod`, SEED_ADMIN)).status, 200);
      assert.equal((await get(`${s.url}/admin/api/summary?env=all`, SEED_ADMIN)).status, 200);
    } finally {
      await s.close();
    }
  });
});

test("the summary JSON has the top-10 per tool and overall, scoped to the chosen env", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seedUsage(pool);
    const s = await serve(pool);
    try {
      const dev = (await (await get(`${s.url}/admin/api/summary?env=dev`, SEED_ADMIN)).json()) as AdminSummary;
      assert.equal(dev.totals.calls, 6);
      assert.deepEqual(dev.topOverall, [
        { email: "a@x.com", calls: 4 },
        { email: "b@x.com", calls: 2 },
      ]);
      assert.deepEqual(
        dev.topPerTool[0]?.users.map((u) => u.email),
        ["a@x.com", "b@x.com"],
      );
      const all = (await (await get(`${s.url}/admin/api/summary?env=all`, SEED_ADMIN)).json()) as AdminSummary;
      assert.equal(all.totals.calls, 106);
      assert.deepEqual(dev.perClient, [{ client: "opencode", calls: 6, users: 2 }]);
    } finally {
      await s.close();
    }
  });
});

test("the page renders the sections and an invalid date is a 400", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await seedUsage(pool);
    const s = await serve(pool);
    try {
      const html = await (await get(`${s.url}/admin?env=dev`, SEED_ADMIN)).text();
      for (const heading of ["Top 10 users per tool", "Top 10 users overall", "Calls per tool", "Clients", "Logins"]) {
        assert.ok(html.includes(heading), heading);
      }
      assert.equal((await get(`${s.url}/admin/api/summary?from=nonsense`, SEED_ADMIN)).status, 400);
    } finally {
      await s.close();
    }
  });
});

test("roles: grant, list, and refuse to revoke the last all-env admin", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const s = await serve(pool);
    const post = (path: string, body: unknown, origin = s.url) =>
      fetch(`${s.url}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "x-test-email": SEED_ADMIN, origin },
        body: JSON.stringify(body),
      });
    try {
      assert.equal((await post("/admin/api/roles/grant", { email: "New@X.com", env: "dev" })).status, 200);
      const roles = (await (await get(`${s.url}/admin/api/roles`, SEED_ADMIN)).json()) as Array<{
        email: string;
        env: string;
      }>;
      assert.ok(roles.some((r) => r.email === "new@x.com" && r.env === "dev"));
      const last = await post("/admin/api/roles/revoke", { email: SEED_ADMIN, env: "*" });
      assert.equal(last.status, 409);
      assert.match(await last.text(), /LAST_ADMIN/);
      assert.equal((await post("/admin/api/roles/grant", { email: "not-an-email", env: "dev" })).status, 400);
      assert.equal((await post("/admin/api/roles/grant", { email: "a@x.com", env: "moon" })).status, 400);
    } finally {
      await s.close();
    }
  });
});

test(
  "a POST without a same-origin Origin header is rejected, and a dev-scoped admin cannot manage roles",
  skipWithoutDb,
  async () => {
    await withTestSchema(async (pool) => {
      await grantRole(pool, { email: "dev@x.com", role: "admin", env: "dev", grantedBy: SEED_ADMIN });
      const s = await serve(pool);
      try {
        const body = JSON.stringify({ email: "a@x.com", env: "dev" });
        const noOrigin = await fetch(`${s.url}/admin/api/roles/grant`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-email": SEED_ADMIN },
          body,
        });
        assert.equal(noOrigin.status, 403);
        const evil = await fetch(`${s.url}/admin/api/roles/grant`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-email": SEED_ADMIN, origin: "https://evil.example" },
          body,
        });
        assert.equal(evil.status, 403);
        const scoped = await fetch(`${s.url}/admin/api/roles/grant`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-email": "dev@x.com", origin: s.url },
          body,
        });
        assert.equal(scoped.status, 403);
      } finally {
        await s.close();
      }
    });
  },
);

const EMPTY: AdminSummary = {
  totals: { calls: 1, errors: 0, logins: 0, users: 1 },
  perTool: [{ tool: "<b>tool</b>", calls: 1, errors: 0, users: 1 }],
  topPerTool: [{ tool: "<b>tool</b>", users: [{ email: 'a"@x.com', calls: 1 }] }],
  topOverall: [{ email: 'a"@x.com', calls: 1 }],
  userTools: [{ email: 'a"@x.com', tool: "<b>tool</b>", calls: 1 }],
  perClient: [{ client: "<img src=x onerror=1>", calls: 1, users: 1 }],
  clientTool: [{ client: "<img src=x onerror=1>", tool: "<b>tool</b>", calls: 1 }],
  loginsOverTime: [],
  loginsPerUser: [{ email: "<script>1</script>", logins: 1, lastLogin: null }],
};

test("the page escapes client names, emails and tool names", () => {
  const html = renderAdminPage({
    summary: EMPTY,
    filter: { env: "dev", from: "2026-12-01", to: "2026-12-08" },
    adminBase: "/admin",
    email: "me@x.com",
    canManageRoles: true,
    roles: [
      { email: "<i>r</i>@x.com", role: "admin", env: "*", grantedAt: "2026-01-01T00:00:00.000Z", grantedBy: "s" },
    ],
  });
  assert.ok(!html.includes("<img src=x"));
  assert.ok(!html.includes("<script>1"));
  assert.ok(!html.includes("<b>tool</b>"));
  assert.ok(!html.includes('a"@x.com'));
  assert.ok(html.includes("&lt;img src=x onerror=1&gt;"));
  assert.ok(html.includes("Content-Security-Policy") === false, "CSP is a header, not markup");
});

test("every role grant and revoke writes an audit entry with actor, target and env", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const entries: Array<Record<string, unknown>> = [];
    const s = await serve(pool, (e) => entries.push(e));
    const post = (path: string, body: unknown) =>
      fetch(`${s.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-email": SEED_ADMIN, origin: s.url },
        body: JSON.stringify(body),
      });
    try {
      await post("/admin/api/roles/grant", { email: "New@X.com", env: "dev" });
      await post("/admin/api/roles/revoke", { email: "new@x.com", env: "dev" });
      await post("/admin/api/roles/revoke", { email: SEED_ADMIN, env: "*" });
      assert.deepEqual(
        entries.map((e) => [e.action, e.actor, e.target, e.env, e.outcome]),
        [
          ["grant", SEED_ADMIN, "new@x.com", "dev", "ok"],
          ["revoke", SEED_ADMIN, "new@x.com", "dev", "ok"],
          ["revoke", SEED_ADMIN, SEED_ADMIN, "*", "last_admin"],
        ],
      );
    } finally {
      await s.close();
    }
  });
});
