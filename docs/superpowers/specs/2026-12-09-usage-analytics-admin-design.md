# Usage analytics store and gateway admin module: design

Date: 2026-12-09. Status: draft for approval.
Supersedes the OTEL-only approach in `docs/superpowers/plans/2026-11-16-mcp-analytics.md` for storage and viewing. That plan's findings (stateless HTTP, lazy auth, client attribution, privacy rules) still apply.

## Intent

The operators of the TDEI MCP gateway need to see how it is used: how often each tool is called, by whom, from which client application (Claude, Codex, OpenCode and so on), how many sign-ins there are, and which client calls which tools. They need a built-in admin page for this, and the data must stay small.

## Goals

1. Count tool calls per tool, per user, per client, and per (client, tool).
2. Count logins (total, per user, over time).
3. Top 10 users for each tool, and top 10 users overall.
4. Everything is scoped by environment (`dev`, `stage`, `prod`) and profile (`core`, `workspace`). Tool names repeat across environments, so counts are never merged across them unless the admin picks "all environments".
5. A `/admin` page on the gateway, restricted by a `roles` table in Postgres.
6. Storage stays small: growth does not depend on call volume.

## Non-goals and anti-goals

- No stdio instrumentation (being deprecated).
- No tracing, latency histograms or OTEL export in this change. They can be added later next to this store.
- Never store argument values, result values, tokens, bearer headers or curl commands. Only emails, tool names, client names, counts, byte sizes and outcome flags.
- A database problem must never fail or slow a tool call.
- No per-call raw event table.

## Constraints from the codebase

- HTTP is stateless: a fresh `McpServer` per request (`src/http.ts`, `handleMcpRequest()`). `clientInfo` is only on `initialize`; `tools/call` carries the bearer but not `clientInfo`.
- Email is trustworthy only after `validateToken()` succeeds (`extractAuthIdentity()` in `src/auth/auth-manager.ts`).
- The container runs several child processes (`src/multi-serve.ts`) behind nginx, possibly several replicas. Counters must not live in one process only; each process flushes its own deltas and Postgres adds them.
- Tool registration sites: `tool()` in `src/intents/register-tools.ts` and the handler in `src/openapi/register-openapi-tools.ts`.
- Per `AGENTS.md`: nothing backend-specific in `tdei-shared/`, and `pnpm precommit` (build, lint, knip, tests, audit, secret scan) must pass.

## Approaches considered

| Approach | Trade-off |
|---|---|
| **A. Hourly counters (chosen).** Aggregate in memory, upsert into `usage_hourly` every ~10 s. | Tiny, fast to query, top-10 and breakdowns are plain SQL. Cannot answer "what exactly happened in call X". |
| B. Raw event per call, partitioned and dropped after N days. | Full detail, but volume-dependent growth and more write load. Not needed for the asks. |
| C. OTEL to App Insights only. | No new database, but no admin UI inside the gateway. Rejected by the owner. |

The owner chose own store plus admin UI (C rejected) and asked for optimised storage, which selects A.

## Design

### Data model (Postgres; migrations in `src/analytics/migrations/*.sql`)

- `analytics_users(id serial pk, email text unique, first_seen, last_seen)`
- `analytics_tools(id serial pk, name text unique)`
- `analytics_clients(id serial pk, name text unique)` (normalised slugs: `claude-desktop, claude-code, codex-cli, codex-desktop, opencode, cursor, vscode, other`)
- `usage_hourly(hour timestamptz, env text, profile text, user_id int, client_id int, tool_id int, calls int, errors int, req_bytes bigint, resp_bytes bigint, primary key (hour, env, profile, user_id, client_id, tool_id))`
- `usage_daily` with the same shape (`day date`), filled by compaction.
- `logins_daily(day date, env text, user_id int, logins int, primary key (day, env, user_id))`
- `roles(user_email text, role text, env text default '*', granted_at, granted_by, primary key (user_email, role, env))`. `env='*'` means every environment. Seed: `pradeepcgudipati@gmail.com`, role `admin`, env `*`.

Email is matched case-insensitively (stored lower-cased).

### Writing

- `src/analytics/recorder.ts` keeps an in-memory map keyed like `usage_hourly` and flushes with one batched `INSERT ... ON CONFLICT DO UPDATE SET calls = usage_hourly.calls + EXCLUDED.calls` every `TDEI_ANALYTICS_FLUSH_MS` (default 10000) and on shutdown.
- If Postgres is unreachable the flush logs once per minute and drops the batch after a cap (default 10k keys) to bound memory. Tool calls are unaffected.
- Disabled unless the `DB_*` database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`) is set. When unset, nothing is recorded and `/admin` reports "analytics not configured".
- Hook points: a `withToolAnalytics()` wrapper at both registration sites records tool, outcome (`isError`) and byte sizes; the HTTP layer supplies validated email, normalised client, `env`, `profile`. Login is recorded where MCP OAuth completes sign-in in `src/oauth/`.
- Client normalisation precedence: `initialize.clientInfo.name`, then `X-TDEI-MCP-Client` header, then `User-Agent`, else `other`. Installer support for `X-TDEI-MCP-Client` is optional and sequenced after the core work.

### Size control

- Growth is bounded by users × tools × clients × hours, independent of call volume.
- Compaction job (daily, run by the gateway with an advisory lock so only one process does it): rows in `usage_hourly` older than `TDEI_ANALYTICS_HOURLY_DAYS` (default 90) are summed into `usage_daily` and deleted; `usage_daily` and `logins_daily` older than `TDEI_ANALYTICS_RETENTION_DAYS` (default 730) are deleted.
- Integer dimension ids instead of repeated strings; no JSON columns.

### Admin module

- Routes on the gateway: `GET /admin` (page) and `GET /admin/api/*` (JSON). Auth reuses the existing MCP OAuth login; the validated email must have a row in `roles` with `role='admin'` and `env` of `*` or the requested env. Otherwise 403.
- Views, all filtered by env (default: one selected env; "all environments" explicit), profile and date range:
  - totals: calls, errors, logins, distinct users
  - calls per tool
  - **top 10 users for each tool**, and **top 10 users overall** (SQL over `usage_hourly` + `usage_daily`, `row_number() over (partition by tool_id order by calls desc)`)
  - calls per user per tool
  - per client: calls, and client × tool matrix
  - logins over time and per user
  - roles: list, grant, revoke (admin only; every change is logged)
- Plain server-rendered HTML with small inline JS in the existing style of `src/http-status-page.ts`; no new front-end framework.

### Config

`TDEI_ANALYTICS_FLUSH_MS`, `TDEI_ANALYTICS_HOURLY_DAYS`, `TDEI_ANALYTICS_RETENTION_DAYS`. Add `pg` as a dependency. Migrations run via `pnpm analytics:migrate` and on gateway start when the URL is set. Deployment: one database per environment (the schema is identical; env columns still exist); local dev uses one database for all. The deploy workflow gets a the `DB_*` database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`) Container App secret (owner provisions Postgres).

### Tests

Recorder aggregation and flush failure handling; client normalisation; env and profile separation (same tool name in two envs stays separate); top-10 queries (per tool and overall, ties, fewer than 10 users); role check (admin `*`, admin scoped to one env, non-admin 403, case-insensitive email); compaction preserves totals; a safety test that serialised rows and logs contain no token, bearer or argument values. DB tests run against a throwaway local Postgres database, skipped when `TDEI_ANALYTICS_TEST_DATABASE_URL` is unset so `pnpm precommit` still passes without Postgres.

## Decisions made by the owner

- Postgres, own store plus `/admin` page; owner provisions the production database.
- Local database for now (`tdei_mcp_analytics` on the local Postgres 17).
- `roles` table in the database; first admin is `pradeepcgudipati@gmail.com`.
- Top 10 users per tool and overall.
- Storage must be optimised; all tool-call data is environment specific.

## My calls (change if wrong)

- Hourly counters with in-memory batching, no raw events.
- Retention defaults: 90 days hourly, 730 days daily.
- Roles carry an `env` column, with `*` for all environments.
- Admin page is server-rendered HTML; role grants editable on the page.
- `X-TDEI-MCP-Client` installer header is optional follow-up work.

## Left to the builder

Exact SQL, file layout under `src/analytics/`, page styling, how to share one flush timer across child processes' per-process recorders, and the compaction scheduler.
