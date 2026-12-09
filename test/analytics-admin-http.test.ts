import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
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

test("the gateway serves /<slug>/admin and answers 503 while analytics is not configured", async () => {
  delete process.env.TDEI_ANALYTICS_DATABASE_URL;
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

test("with a database, an anonymous browser is sent to the admin sign-in", skipWithoutDb, async () => {
  process.env.TDEI_ANALYTICS_DATABASE_URL = TEST_DB_URL as string;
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
    delete process.env.TDEI_ANALYTICS_DATABASE_URL;
    await closeAnalyticsDb();
  }
});

test("the server applies the migrations at start, before any tool call", skipWithoutDb, async () => {
  const admin = new pg.Pool({ connectionString: TEST_DB_URL as string, max: 1 });
  const schema = `t_boot_${randomBytes(4).toString("hex")}`;
  await admin.query(`create schema ${schema}`);
  process.env.TDEI_ANALYTICS_DATABASE_URL = `${TEST_DB_URL}${(TEST_DB_URL as string).includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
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
    delete process.env.TDEI_ANALYTICS_DATABASE_URL;
    await closeAnalyticsDb();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
});
