import type pg from "pg";

export interface Filter {
  /** `dev`, `stage`, `prod`, or `all` for every environment. */
  env: string;
  profile?: string;
  from: Date;
  to: Date;
}

/**
 * Hourly rows in [from, to) plus daily rows whose UTC day is in [from, to).
 * Compaction deletes the hourly rows it rolls up, so the two never overlap.
 * Parameters: $1 env, $2 profile (nullable), $3 from, $4 to.
 */
const USAGE = `
  with u as (
    select env, profile, user_id, client_id, tool_id, calls, errors, req_bytes, resp_bytes
    from usage_hourly
    where hour >= $3 and hour < $4 and ($1 = 'all' or env = $1) and ($2::text is null or profile = $2)
    union all
    select env, profile, user_id, client_id, tool_id, calls, errors, req_bytes, resp_bytes
    from usage_daily
    where day >= ($3::timestamptz at time zone 'UTC')::date and day < ($4::timestamptz at time zone 'UTC')::date
      and ($1 = 'all' or env = $1) and ($2::text is null or profile = $2)
  )`;

/** Login rows have no profile, so their parameters are $1 env, $2 from, $3 to. */
const LOGIN_RANGE = `
  day >= ($2::timestamptz at time zone 'UTC')::date and day < ($3::timestamptz at time zone 'UTC')::date
  and ($1 = 'all' or env = $1)`;

function args(f: Filter): unknown[] {
  return [f.env, f.profile ?? null, f.from.toISOString(), f.to.toISOString()];
}

function loginArgs(f: Filter): unknown[] {
  return [f.env, f.from.toISOString(), f.to.toISOString()];
}

async function usage(
  pool: pg.Pool,
  f: Filter,
  select: string,
  extra: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(`${USAGE} ${select}`, [...args(f), ...extra]);
  return res.rows;
}

export async function getTotals(
  pool: pg.Pool,
  f: Filter,
): Promise<{ calls: number; errors: number; logins: number; users: number }> {
  const [row] = await usage(
    pool,
    f,
    "select coalesce(sum(calls), 0) calls, coalesce(sum(errors), 0) errors, count(distinct user_id) users from u",
  );
  const logins = await pool.query(
    `select coalesce(sum(logins), 0) logins from logins_daily where ${LOGIN_RANGE}`,
    loginArgs(f),
  );
  return {
    calls: Number(row?.calls ?? 0),
    errors: Number(row?.errors ?? 0),
    users: Number(row?.users ?? 0),
    logins: Number(logins.rows[0]?.logins ?? 0),
  };
}

export async function callsPerTool(
  pool: pg.Pool,
  f: Filter,
): Promise<Array<{ tool: string; calls: number; errors: number; users: number }>> {
  const rows = await usage(
    pool,
    f,
    `select t.name tool, sum(u.calls) calls, sum(u.errors) errors, count(distinct u.user_id) users
     from u join analytics_tools t on t.id = u.tool_id group by t.name order by sum(u.calls) desc, t.name`,
  );
  return rows.map((r) => ({
    tool: String(r.tool),
    calls: Number(r.calls),
    errors: Number(r.errors),
    users: Number(r.users),
  }));
}

export async function topUsersPerTool(
  pool: pg.Pool,
  f: Filter,
  limit = 10,
): Promise<Array<{ tool: string; users: Array<{ email: string; calls: number }> }>> {
  const rows = await usage(
    pool,
    f,
    `select tool, email, calls from (
       select t.name tool, us.email, sum(u.calls) calls,
              row_number() over (partition by t.name order by sum(u.calls) desc, us.email) rn,
              sum(sum(u.calls)) over (partition by t.name) tool_total
       from u join analytics_tools t on t.id = u.tool_id join analytics_users us on us.id = u.user_id
       group by t.name, us.email
     ) ranked where rn <= $5 order by tool_total desc, tool, rn`,
    [limit],
  );
  const byTool = new Map<string, Array<{ email: string; calls: number }>>();
  for (const r of rows) {
    const list = byTool.get(String(r.tool)) ?? [];
    list.push({ email: String(r.email), calls: Number(r.calls) });
    byTool.set(String(r.tool), list);
  }
  return [...byTool].map(([tool, users]) => ({ tool, users }));
}

export async function topUsersOverall(
  pool: pg.Pool,
  f: Filter,
  limit = 10,
): Promise<Array<{ email: string; calls: number }>> {
  const rows = await usage(
    pool,
    f,
    `select us.email, sum(u.calls) calls from u join analytics_users us on us.id = u.user_id
     group by us.email order by sum(u.calls) desc, us.email limit $5`,
    [limit],
  );
  return rows.map((r) => ({ email: String(r.email), calls: Number(r.calls) }));
}

export async function callsPerUserTool(
  pool: pg.Pool,
  f: Filter,
): Promise<Array<{ email: string; tool: string; calls: number }>> {
  const rows = await usage(
    pool,
    f,
    `select us.email, t.name tool, sum(u.calls) calls
     from u join analytics_users us on us.id = u.user_id join analytics_tools t on t.id = u.tool_id
     group by us.email, t.name order by us.email, sum(u.calls) desc, t.name`,
  );
  return rows.map((r) => ({ email: String(r.email), tool: String(r.tool), calls: Number(r.calls) }));
}

export async function callsPerClient(
  pool: pg.Pool,
  f: Filter,
): Promise<Array<{ client: string; calls: number; users: number }>> {
  const rows = await usage(
    pool,
    f,
    `select c.name client, sum(u.calls) calls, count(distinct u.user_id) users
     from u join analytics_clients c on c.id = u.client_id group by c.name order by sum(u.calls) desc, c.name`,
  );
  return rows.map((r) => ({ client: String(r.client), calls: Number(r.calls), users: Number(r.users) }));
}

export async function clientToolMatrix(
  pool: pg.Pool,
  f: Filter,
): Promise<Array<{ client: string; tool: string; calls: number }>> {
  const rows = await usage(
    pool,
    f,
    `select c.name client, t.name tool, sum(u.calls) calls
     from u join analytics_clients c on c.id = u.client_id join analytics_tools t on t.id = u.tool_id
     group by c.name, t.name order by c.name, sum(u.calls) desc, t.name`,
  );
  return rows.map((r) => ({ client: String(r.client), tool: String(r.tool), calls: Number(r.calls) }));
}

export async function loginsOverTime(pool: pg.Pool, f: Filter): Promise<Array<{ day: string; logins: number }>> {
  const res = await pool.query(
    `select to_char(day, 'YYYY-MM-DD') d, sum(logins) logins from logins_daily where ${LOGIN_RANGE} group by day order by day`,
    loginArgs(f),
  );
  return res.rows.map((r) => ({ day: String(r.d), logins: Number(r.logins) }));
}

export async function loginsPerUser(
  pool: pg.Pool,
  f: Filter,
): Promise<Array<{ email: string; logins: number; lastLogin: string | null }>> {
  const res = await pool.query(
    `select us.email, sum(l.logins) logins, to_char(max(l.day), 'YYYY-MM-DD') last_login
     from logins_daily l join analytics_users us on us.id = l.user_id
     where ${LOGIN_RANGE.replaceAll("day", "l.day").replaceAll("env", "l.env")}
     group by us.email order by sum(l.logins) desc, us.email`,
    loginArgs(f),
  );
  return res.rows.map((r) => ({
    email: String(r.email),
    logins: Number(r.logins),
    lastLogin: (r.last_login as string | null) ?? null,
  }));
}
