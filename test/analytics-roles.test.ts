import { strict as assert } from "node:assert";
import test from "node:test";
import { grantRole, hasRole, listRoles, revokeRole } from "../src/analytics/roles.js";
import { skipWithoutDb, withTestSchema } from "./helpers/analytics-db.js";

test("the seeded admin is admin in every env, case-insensitively", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    for (const env of ["dev", "stage", "prod"]) {
      assert.equal(await hasRole(pool, "pradeepcgudipati@gmail.com", "admin", env), true);
    }
    assert.equal(await hasRole(pool, "  PradeepCGudipati@Gmail.com ", "admin", "prod"), true);
    assert.equal(await hasRole(pool, "pradeepgudipati@gmail.com", "admin", "prod"), false);
    assert.equal(await hasRole(pool, "nobody@x.com", "admin", "dev"), false);
  });
});

test("an env-scoped admin passes only its env", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await grantRole(pool, { email: "Dev@X.com", role: "admin", env: "dev", grantedBy: "pradeepcgudipati@gmail.com" });
    assert.equal(await hasRole(pool, "dev@x.com", "admin", "dev"), true);
    assert.equal(await hasRole(pool, "dev@x.com", "admin", "prod"), false);
  });
});

test("granting twice leaves one row and records who granted it", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    const input = { email: "a@x.com", role: "admin" as const, env: "dev", grantedBy: "boss@x.com" };
    await grantRole(pool, input);
    await grantRole(pool, input);
    const rows = (await listRoles(pool)).filter((r) => r.email === "a@x.com");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.grantedBy, "boss@x.com");
  });
});

test("the last all-env admin cannot be revoked, a scoped admin can", skipWithoutDb, async () => {
  await withTestSchema(async (pool) => {
    await assert.rejects(
      () => revokeRole(pool, { email: "pradeepcgudipati@gmail.com", role: "admin", env: "*" }),
      /LAST_ADMIN/,
    );
    await grantRole(pool, { email: "dev@x.com", role: "admin", env: "dev", grantedBy: "s" });
    await revokeRole(pool, { email: "dev@x.com", role: "admin", env: "dev" });
    assert.equal(await hasRole(pool, "dev@x.com", "admin", "dev"), false);
    await grantRole(pool, { email: "second@x.com", role: "admin", env: "*", grantedBy: "s" });
    await revokeRole(pool, { email: "pradeepcgudipati@gmail.com", role: "admin", env: "*" });
    assert.equal(await hasRole(pool, "pradeepcgudipati@gmail.com", "admin", "dev"), false);
  });
});
