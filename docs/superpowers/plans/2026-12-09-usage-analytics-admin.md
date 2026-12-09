# Usage Analytics Store and Gateway Admin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record tool calls, logins and clients per environment in Postgres as small hourly counters, and serve a role-protected `/admin` page with per-tool, per-user, per-client and top-10 views.

**Architecture:** An in-memory recorder per gateway process aggregates counts and upserts them into Postgres every ~10 s; failures drop data, never tool calls. Request context (env, profile, validated email, client) travels through `AsyncLocalStorage` from `handleMcpRequest()` to the two tool-registration sites. `/admin` is server-rendered HTML plus JSON endpoints, authorised by a `roles` table.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), `pg`, `node:test` via `tsx`, existing MCP OAuth in `src/oauth/mcp-oauth.ts`.

**Spec:** `docs/superpowers/specs/2026-12-09-usage-analytics-admin-design.md`

## Global Constraints

- Disabled unless the `DB_*` database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`) is set; with it unset nothing is recorded, nothing connects, and `/admin` answers "analytics not configured".
- Never store argument values, result values, tokens, bearer headers, curl commands.
- Every row carries `env` (`dev|stage|prod`) and `profile` (`core|workspace`); the same tool name in two envs is never merged unless the admin picks "all environments".
- Hourly rows are kept `TDEI_ANALYTICS_HOURLY_DAYS` (default 90), daily rows and logins `TDEI_ANALYTICS_RETENTION_DAYS` (default 730). Flush every `TDEI_ANALYTICS_FLUSH_MS` (default 10000). All times UTC.
- Emails are trimmed and lower-cased before storage and before role lookup.
- First admin seeded by migration: `pradeepcgudipati@gmail.com`, role `admin`, env `*`.
- `pnpm precommit` must pass before every commit; never `--no-verify`. No browser or Playwright checks.
- Nothing backend-specific in `src/tdei-shared/`. New code lives in `src/analytics/`.
- DB tests run only when `TDEI_ANALYTICS_TEST_DATABASE_URL` is set (otherwise skipped), so precommit passes without Postgres.

## Review Focus

- Same email in different case or with whitespace is one user, and matches its role row.
- A tool call with no validated email (auth-free tools) is recorded under the reserved user `(anonymous)`, never dropped and never given a forged email.
- Two flushes overlapping, or a flush failing mid-way, never double counts or loses the in-memory delta for later retry (bounded by the cap).
- An env-scoped admin (for example `dev`) cannot read or change `prod` data or roles.
- The last remaining admin cannot be revoked.
- Client names and emails containing `<`, `"` or `&` are escaped in the admin HTML.
- Byte counters exceed 2^31 without overflow, and `pg` bigint strings are returned to the page as numbers.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/analytics/config.ts` | Read the four `TDEI_ANALYTICS_*` env vars into one typed object. |
| `src/analytics/db.ts` | Lazy `pg.Pool`, `runMigrations()`, `closeAnalyticsDb()`. |
| `src/analytics/migrations/001_init.sql` | Schema and admin seed. |
| `src/analytics/recorder.ts` | In-memory aggregation, batched upsert, drop-on-failure. |
| `src/analytics/context.ts` | `AsyncLocalStorage` request context and `normalizeClient()`. |
| `src/analytics/compaction.ts` | Hourly to daily roll-up and retention deletes. |
| `src/analytics/queries.ts` | Read queries for the admin views. |
| `src/analytics/roles.ts` | Role lookup, grant, revoke. |
| `src/analytics/admin-auth.ts` | Admin session cookie and admin sign-in flow. |
| `src/analytics/admin-routes.ts` | `/admin` HTML and `/admin/api/*` handlers. |
| `scripts/analytics-migrate.ts` | `pnpm analytics:migrate`. |
| `test/analytics-*.test.ts`, `test/helpers/analytics-db.ts` | Tests and a throwaway-schema helper. |

---

### Task 1: Config, database access and schema

**Files:**
- Create: `src/analytics/config.ts`, `src/analytics/db.ts`, `src/analytics/migrations/001_init.sql`, `scripts/analytics-migrate.ts`, `test/helpers/analytics-db.ts`, `test/analytics-db.test.ts`
- Modify: `package.json` (dependency `pg`, devDependency `@types/pg`, script `"analytics:migrate": "tsx scripts/analytics-migrate.ts"`)

**Interfaces:**
- Produces:
  - `analyticsConfig(env?: NodeJS.ProcessEnv): { databaseUrl?: string; flushMs: number; hourlyDays: number; retentionDays: number }`
  - `getPool(url: string): Pool` (cached per URL), `runMigrations(pool: Pool): Promise<void>` (idempotent, tracked in table `analytics_migrations(name text primary key)`), `closeAnalyticsDb(): Promise<void>`
  - `withTestSchema(fn: (pool: Pool) => Promise<void>): Promise<void>` in the helper: creates a random schema, sets `search_path`, runs migrations, drops the schema after. DB tests are declared with `{ skip: !process.env.TDEI_ANALYTICS_TEST_DATABASE_URL }`.
- Tables in `001_init.sql`: `analytics_users(id serial pk, email text unique not null, first_seen timestamptz, last_seen timestamptz, login_count int default 0, last_login timestamptz)`, `analytics_tools(id, name unique)`, `analytics_clients(id, name unique)`, `usage_hourly` and `usage_daily` (keys and columns exactly as in the spec; `calls`, `errors` int, `req_bytes`, `resp_bytes` bigint), `logins_daily`, `roles(user_email, role, env default '*', granted_at default now(), granted_by, primary key (user_email, role, env))`. Seed row inserts `(pradeepcgudipati@gmail.com, admin, *, system)` with `on conflict do nothing`. Add an index on `usage_hourly (env, tool_id, hour)`.

- [ ] **Step 1: Write failing tests** in `test/analytics-db.test.ts`: `analyticsConfig({})` returns `flushMs 10000, hourlyDays 90, retentionDays 730` and no `databaseUrl`; `analyticsConfig({TDEI_ANALYTICS_FLUSH_MS:"abc"})` falls back to 10000; with a test DB, `runMigrations` twice succeeds, the seed row exists exactly once, and inserting the same `(hour, env, profile, user_id, client_id, tool_id)` twice violates the primary key.
- [ ] **Step 2: Run** `node --import tsx --test test/analytics-db.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the files above. Migrations are read from the `migrations/` directory next to the module, ordered by filename, each run in a transaction. Ensure the build copies `.sql` files into `dist` (extend the existing build step or `scripts/clean-dist.mjs` flow so `dist/analytics/migrations/*.sql` exists after `pnpm build`).
- [ ] **Step 4: Run** the test again with `TDEI_ANALYTICS_TEST_DATABASE_URL=postgres://$(whoami)@localhost:5432/tdei_mcp_analytics`. Expected: PASS. Run `pnpm build && ls dist/analytics/migrations` and see `001_init.sql`.
- [ ] **Step 5: Commit** `feat(analytics): config, pool and schema`.

---

### Task 2: Recorder (aggregation, batching, failure handling)

**Files:**
- Create: `src/analytics/recorder.ts`, `test/analytics-recorder.test.ts`

**Interfaces:**
- Consumes: `getPool`, `analyticsConfig` (Task 1).
- Produces:
  - `type UsageEvent = { env: string; profile: string; email: string | undefined; client: string; tool: string; isError: boolean; reqBytes: number; respBytes: number; at?: Date }`
  - `class UsageRecorder { constructor(pool: Pool, opts: { flushMs: number; maxKeys: number; log?: (msg: string) => void }); recordCall(e: UsageEvent): void; recordLogin(e: { env: string; email: string; at?: Date }): void; flush(): Promise<void>; start(): void; stop(): Promise<void> }`
  - `getRecorder(): UsageRecorder | undefined` and `initRecorder(): UsageRecorder | undefined` (returns undefined when no database URL is configured). `start()` uses an unref'd interval; `stop()` clears it and does a final flush.
- Normalisation: `email` trimmed and lower-cased; undefined or empty becomes `(anonymous)`. Hour bucket is `at` truncated to the UTC hour.

- [ ] **Step 1: Write failing tests** (use a fake `Pool` capturing queries for unit cases, and the test DB for integration cases): ten `recordCall` for one key produce one row with `calls=10`; `isError` increments `errors`; `Alice@X.com ` and `alice@x.com` land on one user; undefined email stores `(anonymous)`; same tool in `dev` and `prod` gives two rows; a flush that rejects keeps the batch and the next successful flush writes it once (no double count); calling `flush()` twice concurrently writes each event once; when keys exceed `maxKeys` while the database is failing, the oldest batch is dropped and `log` is called; `reqBytes` of `3_000_000_000` round-trips; `recordLogin` increments `analytics_users.login_count`, sets `last_login`, and upserts one `logins_daily` row per (day, env, user).
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement** `UsageRecorder`. Approach: a `Map<string, Counter>` keyed by the full composite; `flush()` swaps the map for a fresh one before any `await`, upserts dimension rows (`insert ... on conflict do update ... returning id`, with an in-process name-to-id cache), then one multi-row `insert ... on conflict (...) do update set calls = usage_hourly.calls + excluded.calls, ...`; on error, merge the swapped batch back into the live map. Log failures at most once per minute.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(analytics): batched usage recorder`.

---

### Task 3: Request context and client detection

**Files:**
- Create: `src/analytics/context.ts`, `test/analytics-context.test.ts`

**Interfaces:**
- Produces:
  - `type AnalyticsContext = { env: string; profile: string; client: string; email?: string }`
  - `runWithAnalyticsContext<T>(ctx: AnalyticsContext, fn: () => T): T`, `currentAnalyticsContext(): AnalyticsContext | undefined`, `setAnalyticsEmail(email: string): void` (mutates the current context; no-op outside one)
  - `normalizeClient(input: { clientInfoName?: string; headerClient?: string; userAgent?: string }): string` returning one of `claude-desktop, claude-code, codex-cli, codex-desktop, opencode, cursor, vscode, other`. Precedence: `clientInfoName`, then `headerClient` (`X-TDEI-MCP-Client`), then `userAgent`. Matching is case-insensitive substring: `claude-code`/`claude code`, `claude` (desktop), `codex` with `desktop` vs not, `opencode`, `cursor`, `vscode`/`visual studio code`/`vs code`. Anything else is `other`.

- [ ] **Step 1: Write failing tests**: each slug from a representative `clientInfoName` (`"claude-ai"`→`claude-desktop`, `"claude-code"`→`claude-code`, `"codex-mcp-client"`→`codex-cli`, `"Codex Desktop"`→`codex-desktop`, `"opencode"`, `"cursor-vscode"`→`cursor`); header wins over User-Agent but not over `clientInfoName`; garbage and empty input give `other`; `setAnalyticsEmail` inside `runWithAnalyticsContext` is visible to an awaited nested async function; outside a context `currentAnalyticsContext()` is undefined.
- [ ] **Step 2: Run** and see FAIL. **Step 3: Implement.** **Step 4: Run** and see PASS.
- [ ] **Step 5: Commit** `feat(analytics): request context and client normalisation`.

---

### Task 4: Record tool calls

**Files:**
- Modify: `src/http.ts` (`handleMcpRequest()` ~lines 320-500 and `serveHttp()` ~line 519), `src/intents/register-tools.ts` (~line 409), `src/openapi/register-openapi-tools.ts` (~line 152)
- Create: `src/analytics/instrument.ts`, `test/analytics-instrument.test.ts`

**Interfaces:**
- Consumes: `currentAnalyticsContext`, `setAnalyticsEmail`, `runWithAnalyticsContext`, `normalizeClient` (Task 3); `getRecorder` (Task 2); `extractAuthIdentity` (`src/auth/auth-manager.ts`).
- Produces: `instrumentToolHandler<A extends unknown[], R>(toolName: string, handler: (...a: A) => Promise<R>): (...a: A) => Promise<R>`. After the handler settles it calls `getRecorder()?.recordCall(...)` using the current context; `isError` is true when the result has `isError: true` or the handler throws (rethrow unchanged). `reqBytes` is the UTF-8 length of `JSON.stringify(args)` (length only, args are not stored); `respBytes` of the JSON result. No-op when no recorder or no context.

- [ ] **Step 1: Write failing tests**: with a stub recorder, a handler returning `{content:[...]}` records one non-error call with the context's env, profile, client and tool name and positive byte counts; a result with `isError:true` records `isError`; a throwing handler records an error and rethrows the same error; no context means nothing recorded; the recorded event never contains argument values (serialise the event and assert the secret arg value is absent). Add an HTTP-level test in the same file (use `test/http-stateless.test.ts` as the pattern for building a test server): a `tools/call` with a valid test bearer records the token's lower-cased email, and a `tools/call` of an auth-free tool records `(anonymous)`.
- [ ] **Step 2: Run** and see FAIL.
- [ ] **Step 3: Implement.** In `handleMcpRequest()`, after reading `parsed`, wrap the request handling in `runWithAnalyticsContext({ env: serverEnvironment, profile: options.serverProfile, client: normalizeClient({ clientInfoName: from the initialize body when present, headerClient: request.headers["x-tdei-mcp-client"], userAgent: request.headers["user-agent"] }) }, ...)`; call `setAnalyticsEmail(extractAuthIdentity(bearer)?.email)` only after `validateToken()` succeeds. `serverEnvironment` is resolved in `serveHttp()`; pass it through `ResolvedHttpOptions` (add a field `serverEnvironment`). Call `initRecorder()?.start()` in `serveHttp()` and `await getRecorder()?.stop()` on shutdown. Wrap the callback passed to `server.registerTool` at both sites with `instrumentToolHandler(name, ...)`. Stdio is not instrumented (no context, so a no-op).
- [ ] **Step 4: Run** `node --import tsx --test test/analytics-instrument.test.ts test/http-stateless.test.ts test/http-tdei-operations.test.ts`. Expected: PASS (existing HTTP tests unchanged).
- [ ] **Step 5: Commit** `feat(analytics): record tool calls per env, user and client`.

---

### Task 5: Record logins

**Files:**
- Modify: `src/oauth/mcp-oauth.ts` (`token()` at ~line 417, the `authorization_code` branch), `src/http.ts` (where `dispatchOAuth` is called, to pass env)
- Test: `test/analytics-login.test.ts`

**Interfaces:**
- Consumes: `getRecorder().recordLogin` (Task 2), `extractAuthIdentity`.
- Produces: `OAuthDispatchInput` gains an optional `onLogin?: (email: string) => void`; `token()` calls it after `redeemOnce` succeeds for the `authorization_code` grant with the email from `opened.access_token`. `http.ts` supplies `onLogin = (email) => getRecorder()?.recordLogin({ env: serverEnvironment, email })`. Refresh grants are not logins.

- [ ] **Step 1: Write failing tests** extending the pattern in `test/mcp-oauth.test.ts`: a successful `authorization_code` exchange calls `onLogin` once with the lower-cased email from the JWT fixture; a refresh-token grant does not; a failed exchange (`invalid_grant`) does not; a token without an email claim does not call `onLogin`; redeeming the same code twice calls it once.
- [ ] **Step 2: Run** `node --import tsx --test test/analytics-login.test.ts test/mcp-oauth.test.ts`, see FAIL. **Step 3: Implement.** **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(analytics): record sign-ins`.

---

### Task 6: Compaction and retention

**Files:**
- Create: `src/analytics/compaction.ts`, `test/analytics-compaction.test.ts`
- Modify: `src/http.ts` (start a daily timer next to the recorder, unref'd)

**Interfaces:**
- Consumes: `analyticsConfig`.
- Produces: `compact(pool: Pool, now?: Date): Promise<{ rolledUpRows: number; deletedDailyRows: number }>`. Takes `pg_try_advisory_lock(727001)` and returns zeros if another process holds it. Sums `usage_hourly` rows older than `now - hourlyDays` into `usage_daily` (add on conflict) and deletes them in one transaction; deletes `usage_daily` and `logins_daily` rows older than `retentionDays`.

- [ ] **Step 1: Write failing tests** (test DB): hourly rows 100 days old become one daily row per key with summed `calls`, `errors`, `req_bytes`, `resp_bytes`, and the hourly rows are gone while 10-day-old rows stay; grand totals across hourly+daily are unchanged by compaction; daily rows older than the retention window are deleted; running `compact` twice does not double count; while one connection holds the advisory lock, `compact` returns `{0,0}` and changes nothing.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(analytics): compaction and retention`.

---

### Task 7: Read queries

**Files:**
- Create: `src/analytics/queries.ts`, `test/analytics-queries.test.ts`

**Interfaces:**
- Consumes: tables from Task 1.
- Produces, all taking `(pool: Pool, f: Filter)` where `Filter = { env: string | "all"; profile?: string; from: Date; to: Date }`, reading `usage_hourly` plus `usage_daily` (daily rows count by their day; no double counting because compaction deletes the hourly rows):
  - `getTotals(): { calls: number; errors: number; logins: number; users: number }`
  - `callsPerTool(): { tool: string; calls: number; errors: number; users: number }[]` (desc by calls)
  - `topUsersPerTool(limit = 10): { tool: string; users: { email: string; calls: number }[] }[]` (window `row_number() over (partition by tool order by calls desc, email)`, at most `limit` per tool)
  - `topUsersOverall(limit = 10): { email: string; calls: number }[]`
  - `callsPerUserTool(): { email: string; tool: string; calls: number }[]`
  - `callsPerClient(): { client: string; calls: number; users: number }[]` and `clientToolMatrix(): { client: string; tool: string; calls: number }[]`
  - `loginsOverTime(): { day: string; logins: number }[]` and `loginsPerUser(): { email: string; logins: number; lastLogin: string | null }[]`
- Numbers returned as JS numbers (convert pg bigint strings).

- [ ] **Step 1: Write failing tests** seeded with fixed rows across `dev` and `prod`: top-10 per tool returns at most 10 users per tool, ordered, ties broken by email, and a tool with 3 users returns 3; `env:"dev"` excludes `prod` rows and `env:"all"` includes both; the same tool name in two envs is two entries per env but one entry under `all` with summed calls; `from/to` excludes out-of-range hours; rows in `usage_daily` are included; `(anonymous)` appears like any user; a byte total above 2^31 comes back as a number.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(analytics): admin read queries`.

---

### Task 8: Roles and admin authentication

**Files:**
- Create: `src/analytics/roles.ts`, `src/analytics/admin-auth.ts`, `test/analytics-roles.test.ts`, `test/analytics-admin-auth.test.ts`
- Modify: `src/oauth/mcp-oauth.ts` (admin sign-in branch), `src/http.ts` (resolve admin identity)

**Interfaces:**
- Produces in `roles.ts`:
  - `hasRole(pool, email: string, role: "admin", env: string): Promise<boolean>` (true if a row has `env='*'` or `env = env`; email normalised)
  - `listRoles(pool): Promise<{ email: string; role: string; env: string; grantedAt: string; grantedBy: string }[]>`
  - `grantRole(pool, input: { email: string; role: "admin"; env: string; grantedBy: string }): Promise<void>` (idempotent)
  - `revokeRole(pool, input: { email: string; role: "admin"; env: string }): Promise<void>`; throws `Error("LAST_ADMIN")` if it would leave zero `admin` rows with `env='*'`.
- Produces in `admin-auth.ts`: `signAdminSession(email: string, secret: string, now?: number): string` and `readAdminSession(cookieHeader: string | undefined, secret: string, now?: number): string | undefined` (HMAC-SHA256 over `email|exp`, 8 h lifetime, `HttpOnly; Secure; SameSite=Lax; Path=/` cookie named `tdei_admin`, secret is the same `TDEI_OAUTH_SECRET` the sign-in code uses); `resolveAdminEmail(req): Promise<string | undefined>` trying, in order, the session cookie, a validated `Authorization: Bearer` token (`extractAuthIdentity` after `validateToken`), then on a non-gateway loopback server the process-wide login's email.
- Admin browser sign-in: `GET /admin/login` starts the same SSO redirect as `authorize()` but the pending-login cookie carries `admin: true` and no client redirect; in `oauthCallbackResult()`, when `pending.admin` is set, exchange the code, read the email from the access token, set the `tdei_admin` cookie, and 302 to `/admin` instead of sealing an authorization code. Read `authorize()` and `oauthCallbackResult()` fully before changing them; the existing client flow must stay byte-identical.

- [ ] **Step 1: Write failing tests**: `hasRole` is true for the seeded admin in any env, case-insensitive; an `env='dev'` admin passes `dev` and fails `prod`; unknown email false; `grantRole` twice leaves one row; revoking the only `*` admin throws `LAST_ADMIN`, revoking a scoped admin works; `readAdminSession` rejects a tampered cookie, an expired one and a cookie signed with another secret; the OAuth callback with an admin pending login sets `tdei_admin` and redirects to `/admin`, and with a normal pending login behaves exactly as before (existing `test/mcp-oauth.test.ts` still passes).
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4:** PASS, including `test/mcp-oauth.test.ts`.
- [ ] **Step 5: Commit** `feat(analytics): roles table access and admin sign-in`.

---

### Task 9: Admin routes and page

**Files:**
- Create: `src/analytics/admin-routes.ts`, `test/analytics-admin-routes.test.ts`
- Modify: `src/http.ts` (route `/admin` and `/admin/*` before the MCP path handling, near `/health` ~line 615)

**Interfaces:**
- Consumes: Tasks 7 and 8.
- Produces: `handleAdminRequest(req: IncomingMessage, res: ServerResponse, ctx: { pool: Pool | undefined; secret: string; resolveAdminEmail: (req: IncomingMessage) => Promise<string | undefined> }): Promise<boolean>` returning true when it handled the request.
- Routes: `GET /admin` (HTML page), `GET /admin/login`, `GET /admin/api/summary?env=&profile=&from=&to=` (totals, calls per tool, top 10 per tool, top 10 overall, per client, client×tool, logins), `GET /admin/api/user-tools`, `GET /admin/api/roles`, `POST /admin/api/roles/grant`, `POST /admin/api/roles/revoke` (JSON bodies, same-origin check using the existing `checkCors`/`Origin` handling). Unauthenticated browser requests to `/admin` redirect to `/admin/login`; API requests get 401 JSON. A signed-in non-admin for the requested env gets 403. `env` defaults to the server's own env; `all` requires a `*` admin. With no pool configured: 503 page "analytics not configured".
- Page: server-rendered HTML in the style of `src/http-status-page.ts` (same `escapeHtml`, security headers `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, a restrictive `Content-Security-Policy`), env/profile/date-range filter form, tables for totals, calls per tool, "Top 10 users per tool", "Top 10 users overall", calls per user per tool, clients, client × tool, logins, and a roles panel with grant and revoke forms.

- [ ] **Step 1: Write failing tests** (test DB, request through a real `http` server with a stubbed `resolveAdminEmail`): no identity gives 302 to `/admin/login` for `/admin` and 401 for the API; non-admin gets 403; `dev`-scoped admin gets 200 for `env=dev` and 403 for `env=prod` and for `env=all`; `*` admin gets all; summary JSON for seeded data matches the query results including top-10 shape; grant then list shows the new role; revoking the last `*` admin returns 409 with `LAST_ADMIN`; a client named `<img src=x onerror=1>` and an email containing `"` render escaped in the page; with no pool configured `/admin` returns 503; a POST without a same-origin `Origin` header is rejected.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4:** PASS. Also load `/admin` against the local database by hand once (`pnpm dev:multi` or `pnpm dev` with the `DB_*` database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`) set) and read the page text with `curl`; no browser automation.
- [ ] **Step 5: Commit** `feat(analytics): admin page and API`.

---

### Task 10: Docs, deploy secret and full gate

**Files:**
- Modify: `README.md` (env table near the `TDEI_OAUTH_SECRET` row, plus a new "Usage analytics and admin" section: what is collected and not collected, local Postgres setup, `pnpm analytics:migrate`, `/admin`), `AGENTS.md` (add `src/analytics/` to the architecture table and a rule that analytics never stores argument or result values), `.github/workflows/dev-deplyment.yml` (pass the `DB_*` database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`) from a GitHub secret into a Container App secret and env var, following the existing `TDEI_OAUTH_SECRET` step; if the secret is absent, skip with a notice and do not fail the deploy), `docs/superpowers/plans/2026-11-16-mcp-analytics.md` (status line: superseded for storage and viewing by this plan), `knip.json` only if knip reports the SQL or script entries.

- [ ] **Step 1:** Update the files above. The README local setup block must be exactly: `brew services start postgresql@17`, `createdb tdei_mcp_analytics`, `export the DB_* database settings="postgres://$(whoami)@localhost:5432/tdei_mcp_analytics"`, `pnpm analytics:migrate`.
- [ ] **Step 2: Run** `TDEI_ANALYTICS_TEST_DATABASE_URL=postgres://$(whoami)@localhost:5432/tdei_mcp_analytics pnpm precommit`. Expected: exits 0 (build, lint, knip, tool-fields, tests with coverage, audit, secret scan). Fix any knip "unused export" by removing the export.
- [ ] **Step 3: Run** `pnpm precommit` without the test URL. Expected: exits 0 (DB tests skipped).
- [ ] **Step 4: Commit** `docs(analytics): README, AGENTS and deploy wiring`.
