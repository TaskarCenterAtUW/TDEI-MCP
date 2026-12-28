import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";
import pg from "pg";

process.env.TDEI_SESSION_DIR = mkdtempSync(join(tmpdir(), "tdei-admin-http-sessions-"));

import { closeAnalyticsDb } from "../src/analytics/db.js";
import { setRecorder } from "../src/analytics/recorder.js";
import { skipWithoutDb, TEST_DB_URL } from "./helpers/analytics-db.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

const DB_KEYS = ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "PGOPTIONS"] as const;

/** Points the DB_* settings at the test database, optionally inside one schema (via PGOPTIONS). */
function useTestDb(schema?: string): void {
  const url = new URL(TEST_DB_URL as string);
  process.env.DB_HOST = url.hostname;
  process.env.DB_PORT = url.port || "5432";
  process.env.DB_USER = decodeURIComponent(url.username);
  process.env.DB_PASSWORD = decodeURIComponent(url.password) || "unused";
  process.env.DB_NAME = url.pathname.slice(1);
  if (schema) process.env.PGOPTIONS = `-c search_path=${schema}`;
}

function clearDbEnv(): void {
  for (const key of DB_KEYS) delete process.env[key];
}

test("the gateway serves /<slug>/admin and answers 503 while analytics is not configured", async () => {
  clearDbEnv();
  setRecorder(undefined);
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const res = await fetch(`${handle.url}/tdei-core-dev/admin`, { redirect: "manual" });
    assert.equal(res.status, 503);
    assert.match(await res.text(), /not configured/);
    const api = await fetch(`${handle.url}/tdei-core-dev/admin/api/summary`, { redirect: "manual" });
    assert.equal(api.status, 503);
  } finally {
    await handle.close();
  }
});

test("with TDEI_ADMIN_ENABLED=false the gateway does not serve /admin at all (404 fallthrough)", async () => {
  process.env.TDEI_ADMIN_ENABLED = "false";
  clearDbEnv();
  setRecorder(undefined);
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    for (const path of ["/tdei-core-dev/admin", "/tdei-core-dev/admin/login", "/tdei-core-dev/admin/api/summary"]) {
      const res = await fetch(`${handle.url}${path}`, { redirect: "manual" });
      assert.equal(res.status, 404, path);
    }
  } finally {
    delete process.env.TDEI_ADMIN_ENABLED;
    await handle.close();
  }
});

test("published package excludes the /admin modules and http.ts loads them only lazily", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { files: string[] };
  for (const mod of ["admin-auth", "admin-page", "admin-routes", "queries", "roles"]) {
    assert.ok(pkg.files.includes(`!dist/analytics/${mod}.js`), `${mod}.js must be excluded from the published package`);
    assert.ok(
      pkg.files.includes(`!dist/analytics/${mod}.d.ts`),
      `${mod}.d.ts must be excluded from the published package`,
    );
  }
  const http = readFileSync(new URL("../src/http.ts", import.meta.url), "utf-8");
  assert.doesNotMatch(http, /^import [^\n]*analytics\/(admin-routes|admin-auth)\.js/m);
  assert.match(http, /import\("\.\/analytics\/admin-routes\.js"\)/);
});

test("with a database, an anonymous browser is sent to the admin sign-in", skipWithoutDb, async () => {
  useTestDb();
  setRecorder(undefined);
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const res = await fetch(`${handle.url}/tdei-core-dev/admin`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/tdei-core-dev/admin/login");
    const login = await fetch(`${handle.url}/tdei-core-dev/admin/login`, { redirect: "manual" });
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie") ?? "", /tdei_admin=/);
  } finally {
    await handle.close();
    setRecorder(undefined);
    clearDbEnv();
    await closeAnalyticsDb();
  }
});

test("the server applies the migrations at start, before any tool call", skipWithoutDb, async () => {
  const admin = new pg.Pool({ connectionString: TEST_DB_URL as string, max: 1 });
  const schema = `t_boot_${randomBytes(4).toString("hex")}`;
  await admin.query(`create schema ${schema}`);
  useTestDb(schema);
  setRecorder(undefined);
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    let found = false;
    for (let i = 0; i < 40 && !found; i++) {
      const r = await admin.query(
        "select 1 from information_schema.tables where table_schema = $1 and table_name = 'roles'",
        [schema],
      );
      found = (r.rowCount ?? 0) > 0;
      if (!found) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(found, true, "roles table should exist shortly after start");
    const res = await fetch(`${handle.url}/tdei-core-dev/admin`, { redirect: "manual" });
    assert.equal(res.status, 302);
  } finally {
    await handle.close();
    setRecorder(undefined);
    clearDbEnv();
    await closeAnalyticsDb();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
