import type pg from "pg";

export interface RoleRow {
  email: string;
  role: string;
  env: string;
  grantedAt: string;
  grantedBy: string;
}

const clean = (email: string): string => email.trim().toLowerCase();

/** True when the user holds `role` for `env`, directly or through an all-environments (`*`) grant. */
export async function hasRole(pool: pg.Pool, email: string, role: "admin", env: string): Promise<boolean> {
  const res = await pool.query(
    "select 1 from roles where user_email = $1 and role = $2 and (env = '*' or env = $3) limit 1",
    [clean(email), role, env],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listRoles(pool: pg.Pool): Promise<RoleRow[]> {
  const res = await pool.query(
    "select user_email, role, env, granted_at, granted_by from roles order by user_email, role, env",
  );
  return res.rows.map((r) => ({
    email: String(r.user_email),
    role: String(r.role),
    env: String(r.env),
    grantedAt: new Date(r.granted_at as string).toISOString(),
    grantedBy: String(r.granted_by),
  }));
}

export async function grantRole(
  pool: pg.Pool,
  input: { email: string; role: "admin"; env: string; grantedBy: string },
): Promise<void> {
  await pool.query(
    "insert into roles(user_email, role, env, granted_by) values ($1, $2, $3, $4) on conflict do nothing",
    [clean(input.email), input.role, input.env, clean(input.grantedBy)],
  );
}

/** Removes a role. Throws `LAST_ADMIN` rather than leave no all-environments admin. */
export async function revokeRole(pool: pg.Pool, input: { email: string; role: "admin"; env: string }): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const admins = await client.query("select user_email from roles where role = 'admin' and env = '*' for update");
    const target = clean(input.email);
    const removesLastAdmin =
      input.role === "admin" &&
      input.env === "*" &&
      admins.rows.length <= 1 &&
      admins.rows.some((r) => r.user_email === target);
    if (removesLastAdmin) throw new Error("LAST_ADMIN");
    await client.query("delete from roles where user_email = $1 and role = $2 and env = $3", [
      target,
      input.role,
      input.env,
    ]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
