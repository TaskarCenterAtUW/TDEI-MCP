import { analyticsConfig } from "./config.js";
import { getPool, runMigrations } from "./db.js";

export interface UsageEvent {
  env: string;
  profile: string;
  email: string | undefined;
  client: string;
  tool: string;
  isError: boolean;
  reqBytes: number;
  respBytes: number;
  at?: Date;
}

export interface DbClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(): void;
}
export interface PoolLike {
  connect(): Promise<DbClient>;
}

export const ANONYMOUS_USER = "(anonymous)";

interface Counter {
  hour: string;
  env: string;
  profile: string;
  email: string;
  client: string;
  tool: string;
  calls: number;
  errors: number;
  reqBytes: number;
  respBytes: number;
}
interface LoginCounter {
  day: string;
  env: string;
  email: string;
  logins: number;
  last: Date;
}

export function normalizeEmail(email: string | undefined): string {
  const value = (email ?? "").trim().toLowerCase();
  return value || ANONYMOUS_USER;
}

function hourOf(at: Date): string {
  const d = new Date(at);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

function mergeCounters(into: Map<string, Counter>, from: Map<string, Counter>): void {
  for (const [key, c] of from) {
    const existing = into.get(key);
    if (!existing) {
      into.set(key, { ...c });
      continue;
    }
    existing.calls += c.calls;
    existing.errors += c.errors;
    existing.reqBytes += c.reqBytes;
    existing.respBytes += c.respBytes;
  }
}

function mergeLogins(into: Map<string, LoginCounter>, from: Map<string, LoginCounter>): void {
  for (const [key, l] of from) {
    const existing = into.get(key);
    if (!existing) {
      into.set(key, { ...l });
      continue;
    }
    existing.logins += l.logins;
    if (l.last > existing.last) existing.last = l.last;
  }
}

export interface RecorderOptions {
  flushMs: number;
  maxKeys: number;
  log?: (message: string) => void;
  /** Runs before the first successful flush (for example migrations). Retried until it succeeds. */
  prepare?: () => Promise<void>;
}

/**
 * Aggregates tool calls and logins in memory and upserts them as hourly counters.
 * Only names, counts and sizes are ever held; argument and result values never reach it.
 */
export class UsageRecorder {
  private calls = new Map<string, Counter>();
  private logins = new Map<string, LoginCounter>();
  private tail: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private prepared = false;
  private lastLogAt = 0;
  private readonly ids = {
    users: new Map<string, number>(),
    tools: new Map<string, number>(),
    clients: new Map<string, number>(),
  };

  constructor(
    private readonly pool: PoolLike,
    private readonly opts: RecorderOptions,
  ) {}

  recordCall(e: UsageEvent): void {
    const hour = hourOf(e.at ?? new Date());
    const email = normalizeEmail(e.email);
    const key = [hour, e.env, e.profile, email, e.client, e.tool].join("\u0000");
    let c = this.calls.get(key);
    if (!c) {
      c = {
        hour,
        env: e.env,
        profile: e.profile,
        email,
        client: e.client,
        tool: e.tool,
        calls: 0,
        errors: 0,
        reqBytes: 0,
        respBytes: 0,
      };
      this.calls.set(key, c);
    }
    c.calls += 1;
    if (e.isError) c.errors += 1;
    c.reqBytes += Math.max(0, Math.trunc(e.reqBytes));
    c.respBytes += Math.max(0, Math.trunc(e.respBytes));
  }

  recordLogin(e: { env: string; email: string; at?: Date }): void {
    const at = e.at ?? new Date();
    const email = normalizeEmail(e.email);
    const day = at.toISOString().slice(0, 10);
    const key = [day, e.env, email].join("\u0000");
    const existing = this.logins.get(key);
    if (existing) {
      existing.logins += 1;
      if (at > existing.last) existing.last = at;
    } else {
      this.logins.set(key, { day, env: e.env, email, logins: 1, last: at });
    }
  }

  pendingKeys(): number {
    return this.calls.size + this.logins.size;
  }

  flush(): Promise<void> {
    const run = this.tail.then(() => this.doFlush());
    this.tail = run.catch(() => {});
    return run;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  private log(message: string): void {
    const now = Date.now();
    if (now - this.lastLogAt < 60_000) return;
    this.lastLogAt = now;
    this.opts.log?.(message);
  }

  private async doFlush(): Promise<void> {
    if (this.calls.size === 0 && this.logins.size === 0) return;
    // Swap before any await so events recorded during the write belong to the next batch.
    const calls = this.calls;
    const logins = this.logins;
    this.calls = new Map();
    this.logins = new Map();
    try {
      if (!this.prepared && this.opts.prepare) {
        await this.opts.prepare();
      }
      this.prepared = true;
      await this.write(calls, logins);
    } catch (error) {
      this.requeue(calls, logins);
      this.log(`[analytics] flush failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private requeue(calls: Map<string, Counter>, logins: Map<string, LoginCounter>): void {
    const mergedCalls = new Map<string, Counter>();
    mergeCounters(mergedCalls, calls);
    mergeCounters(mergedCalls, this.calls);
    const mergedLogins = new Map<string, LoginCounter>();
    mergeLogins(mergedLogins, logins);
    mergeLogins(mergedLogins, this.logins);
    let dropped = 0;
    while (mergedCalls.size + mergedLogins.size > this.opts.maxKeys) {
      const first = mergedCalls.keys().next();
      if (!first.done) mergedCalls.delete(first.value);
      else {
        const firstLogin = mergedLogins.keys().next();
        if (firstLogin.done) break;
        mergedLogins.delete(firstLogin.value);
      }
      dropped += 1;
    }
    this.calls = mergedCalls;
    this.logins = mergedLogins;
    if (dropped > 0) this.log(`[analytics] dropped ${dropped} aggregated rows while the database is unavailable`);
  }

  /** Resolves ids for `names`; ids created by this write go in `fresh` and enter the cache only after commit. */
  private async dimension(
    client: DbClient,
    kind: "users" | "tools" | "clients",
    names: string[],
    fresh: Map<string, number>,
  ): Promise<Map<string, number>> {
    const cache = this.ids[kind];
    const missing = [...new Set(names)].filter((n) => !cache.has(n));
    if (missing.length > 0) {
      const sql =
        kind === "users"
          ? "insert into analytics_users(email) select unnest($1::text[]) on conflict (email) do update set last_seen = now() returning id, email as key"
          : `insert into analytics_${kind}(name) select unnest($1::text[]) on conflict (name) do update set name = excluded.name returning id, name as key`;
      const res = await client.query(sql, [missing]);
      for (const row of res.rows) fresh.set(String(row.key), Number(row.id));
    }
    return new Map([...cache, ...fresh]);
  }

  private async write(calls: Map<string, Counter>, logins: Map<string, LoginCounter>): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const callRows = [...calls.values()];
      const loginRows = [...logins.values()];
      const freshUsers = new Map<string, number>();
      const freshTools = new Map<string, number>();
      const freshClients = new Map<string, number>();
      const users = await this.dimension(
        client,
        "users",
        [...callRows.map((c) => c.email), ...loginRows.map((l) => l.email)],
        freshUsers,
      );
      const tools = await this.dimension(
        client,
        "tools",
        callRows.map((c) => c.tool),
        freshTools,
      );
      const clients = await this.dimension(
        client,
        "clients",
        callRows.map((c) => c.client),
        freshClients,
      );
      if (callRows.length > 0) {
        await client.query(
          `insert into usage_hourly(hour, env, profile, user_id, client_id, tool_id, calls, errors, req_bytes, resp_bytes)
           select * from unnest($1::timestamptz[], $2::text[], $3::text[], $4::int[], $5::int[], $6::int[], $7::bigint[], $8::bigint[], $9::bigint[], $10::bigint[])
           on conflict (hour, env, profile, user_id, client_id, tool_id) do update set
             calls = usage_hourly.calls + excluded.calls,
             errors = usage_hourly.errors + excluded.errors,
             req_bytes = usage_hourly.req_bytes + excluded.req_bytes,
             resp_bytes = usage_hourly.resp_bytes + excluded.resp_bytes`,
          [
            callRows.map((c) => c.hour),
            callRows.map((c) => c.env),
            callRows.map((c) => c.profile),
            callRows.map((c) => users.get(c.email)),
            callRows.map((c) => clients.get(c.client)),
            callRows.map((c) => tools.get(c.tool)),
            callRows.map((c) => c.calls),
            callRows.map((c) => c.errors),
            callRows.map((c) => c.reqBytes),
            callRows.map((c) => c.respBytes),
          ],
        );
      }
      if (loginRows.length > 0) {
        await client.query(
          `insert into logins_daily(day, env, user_id, logins)
           select * from unnest($1::date[], $2::text[], $3::int[], $4::int[])
           on conflict (day, env, user_id) do update set logins = logins_daily.logins + excluded.logins`,
          [
            loginRows.map((l) => l.day),
            loginRows.map((l) => l.env),
            loginRows.map((l) => users.get(l.email)),
            loginRows.map((l) => l.logins),
          ],
        );
        const perUser = new Map<number, { n: number; last: Date }>();
        for (const l of loginRows) {
          const id = users.get(l.email);
          if (id === undefined) continue;
          const cur = perUser.get(id);
          perUser.set(id, { n: (cur?.n ?? 0) + l.logins, last: cur && cur.last > l.last ? cur.last : l.last });
        }
        await client.query(
          `update analytics_users u set login_count = u.login_count + v.n, last_login = greatest(coalesce(u.last_login, v.t), v.t)
           from unnest($1::int[], $2::int[], $3::timestamptz[]) as v(id, n, t) where u.id = v.id`,
          [
            [...perUser.keys()],
            [...perUser.values()].map((v) => v.n),
            [...perUser.values()].map((v) => v.last.toISOString()),
          ],
        );
      }
      await client.query("commit");
      for (const [name, id] of freshUsers) this.ids.users.set(name, id);
      for (const [name, id] of freshTools) this.ids.tools.set(name, id);
      for (const [name, id] of freshClients) this.ids.clients.set(name, id);
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

let recorder: UsageRecorder | undefined;

export function getRecorder(): UsageRecorder | undefined {
  return recorder;
}

/** Replaces the process-wide recorder. Used by tests. */
export function setRecorder(next: UsageRecorder | undefined): void {
  recorder = next;
}

/** Creates the process-wide recorder when the DB_* database settings are set; otherwise analytics stays off. */
export function initRecorder(env: NodeJS.ProcessEnv = process.env): UsageRecorder | undefined {
  if (recorder) return recorder;
  const cfg = analyticsConfig(env);
  if (!cfg.databaseUrl) return undefined;
  const pool = getPool(cfg.databaseUrl, cfg.dbSsl);
  recorder = new UsageRecorder(pool, {
    flushMs: cfg.flushMs,
    maxKeys: 10_000,
    log: (m) => console.error(m),
    prepare: () => runMigrations(pool),
  });
  return recorder;
}
