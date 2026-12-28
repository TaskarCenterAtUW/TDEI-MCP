# TDEI-MCP performance audit

Audit date: 2026-12-28

Scope: latency, throughput, memory, concurrency, and LLM token efficiency of this repository. Findings come from static inspection of the current source. Runtime numbers still need the measurement plan in section 5.

The only Critical item was project-group/service `tdei_find_datasets` scans retaining full dataset records. That scan now trims records at collect time (`trimForDatasetListing`). High, Medium, and Low items remain open.

## 1. Architecture and request flow

**STDIO (`src/index.ts` → `createServer`)**  
One process, one `McpServer`. Semantic `tdei_*` tools call `HttpTdeiOperations` with global `fetch`. Raw OpenAPI tools go through a shared `OpenApiMcpClient`. Spec load is awaited before the handshake (`src/server.ts` `createServer`).

**HTTP / gateway (`src/http.ts` `serveHttp`)**  
Each MCP HTTP request is handled independently (`sessionIdGenerator: undefined`, line 495). The handler:

1. Buffers the full body (`readBody`, lines 154–157).
2. Optionally validates the bearer (`AuthManager.validateToken`, 60s cache).
3. Builds a **new** `McpServer` via `createHttpSemanticServer` (`src/http.ts` 379–488, `src/http-semantic-server.ts` 76–108).
4. Re-registers semantic tools and OpenAPI tools (`attachOpenApiTools`, lines 316–325).
5. Runs the tool, serializes the result, then closes the server (lines 505–508).

The OpenAPI client and compiled spec **are** process-wide (`sessionOpenApiClient` in `serveHttp`). The semantic read cache is **not**: `new SemanticIntentModule(...)` is created per request, so the 60s / 5min TTL maps die with the request.

**Downstream**

- Semantic reads: `HttpTdeiOperations.send` → `loggedFetch` → `response.text()` → JSON parse. Timeout 15s, no retry.
- Raw tools: `OpenApiMcpClient.callTool` with 30s timeout; GETs retry up to 3 times.
- File bytes never enter the server; uploads/downloads return client-side curl.
- Gateway children are capped at 96 MB old space (`src/multi-serve.ts` 47–58).

```
MCP tools/call
  → (HTTP) new McpServer + tool registration
  → auth gate / token
  → semantic module or OpenApiMcpClient
  → TDEI HTTP (full body in memory)
  → shape / truncate (256 KB)
  → JSON text back to the LLM
```

## 2. Findings

| Severity | File / Line(s) | Category | Bottleneck and impact | Recommended fix | Status |
|---|---|---|---|---|---|
| **Critical** | `src/intents/semantic-intent-module.ts` `scanAndSelect` 889–968, `scanDatasetPages` 1773–1822, `createDatasetCollector` 524–565; `src/multi-serve.ts` 47–58 | Memory | Project-group/service `tdei_find_datasets` scans kept **full** dataset records. TCAT already trimmed (`trimForTcatReport` 649–675) because 4,000 × ~40 KB records are ~160 MB (`test/tcat-scan-memory.test.ts`). Gateway children have a 96 MB heap. A large group scan could OOM the child. | Trim retained records to the fields listings and follow-up tools actually read. Keep full records only for exact id lookups such as `tdei_get_dataset_details`. | **Fixed.** `scanAndSelect` now passes `trim: trimForDatasetListing` (lines 630–646, 916). Listing rows keep ids, name, version, status, data type, slim project-group/service, timestamps, and `metadata.dataset_detail` name/version. Exact `tdei_dataset_id` lookups still return the full record. Covered by `test/tcat-scan-memory.test.ts`. |
| **High** | `src/http.ts` 379–508; `src/http-semantic-server.ts` 76–108; `src/intents/semantic-intent-module.ts` 678–679, 912–928 | Caching / throughput | HTTP builds a new `SemanticIntentModule` per request. `readCache` (project groups 60s, dataset scans 60s, versions/capabilities 5 min) never hits across tool calls. Follow-up questions re-scan every dataset page. | Keep one process-level cache keyed by token hash (same scheme as `cached()`), shared across requests. | Open |
| **High** | `src/http.ts` 316–325, 491–493; `src/openapi/register-openapi-tools.ts`; `src/config-file.ts` | Startup / throughput | Every HTTP MCP request reconstructs the server and re-registers every tool. `loadConfigFile()` does sync `existsSync` + `readFileSync` + Zod parse on that path. Handshake (`initialize` / `tools/list`) pays this too. | Reuse one `McpServer` (or a pre-registered tool catalog) per process; bind the caller bearer via existing `requestBearer`. Cache the parsed config file until `tdei_reload_config`. | Open |
| **High** | `src/intents/semantic-intent-module.ts` 482–484, 1797 | Network | Dataset scans use `page_size` **10**, sequentially, up to 1,000 pages. The API allows 50; the client TCAT scanner already uses 50 (`src/intents/tcat-client-scan.ts` 60). A 400-record group is ~40 round trips instead of ~8. | Scan with `page_size` 50. After `X-Total-Count` is known, fetch remaining pages with bounded concurrency (2–3), still trimming as pages arrive. | Open |
| **High** | `src/intents/semantic-intent-module.ts` 811–821; `src/intents/register-tools.ts` | Tokens | `tdei_find_datasets` / `tdei_get_dataset_details` return `matches[].dataset` as the API record plus a compact markdown `table`. Project-group scans now return trimmed records; place/bbox/id lookups still return the raw record, including metadata and `dataset_area` geometry the table does not need. `limit` can be 500. | Return a projected row (the table columns + ids) for every listing path. Fetch full metadata only in `tdei_get_dataset_details`. | Open (scan path now trimmed; non-scan listings still return full records) |
| **High** | `src/adapters/openapi-result-decoder.ts` 77–78, 86; `src/tdei-workspace/extras-client.ts` 22–23 | Tokens | Raw OpenAPI and workspace extra tools pretty-print JSON (`JSON.stringify(..., null, 2)`). Semantic tools already emit compact JSON. Indentation inflates tokens and can hit the 256 KB cap sooner. | Use compact `JSON.stringify` for tool results, same as `jsonIntentResult`. | Open |
| **High** | `src/intents/descriptions.ts` 19 (`findDatasets`); semantic descriptions totaling ~41,590 chars (~10.4k tokens); `src/intents/instructions/tdei-core-instructions.ts` core instructions ~30,852 chars (~7.7k tokens); workspace ~28,338 chars (~7.1k tokens) | Tokens / tool selection | Every turn ships a very large instruction + tool catalog. `findDatasets`, `listServices`, `listMyProjectGroups`, and `listJobs` descriptions repeat pagination, caching, and presentation rules already in server instructions. This slows tool choice and burns context before any API call. | Move shared rules to server instructions once. Keep each tool description to purpose, required ids, and one-line caveats. | Open |
| **High** | `src/adapters/http-tdei-operations.ts` 337–360; `src/intents/semantic-intent-module.ts` 3101–3124 | Memory | `tdei_download_feedbacks` downloads the **entire** CSV/GeoJSON into a string, then returns a 4,000-char preview plus a client curl. Large exports inflate heap on a 96 MB child and can hit the 15s timeout. | Do not fetch the body on the server. Return the curl/`transfer` only (same pattern as dataset download). | Open |
| **Medium** | `src/adapters/http-tdei-operations.ts` 73–91 | Network | Semantic HTTP uses a 15s timeout and **no retry**. OpenAPI GETs retry 408/429/502/503/504 up to 3 times. Transient blips fail semantic tools immediately; slow tag-quality calls can abort at 15s. | Align GET retry/backoff with the OpenAPI client. Give tag-quality / compare a longer timeout than list calls. | Open |
| **Medium** | `src/intents/semantic-intent-module.ts` 720–724 | Network / correctness | `accessibleProjectGroups` loads only page 1, size 50. `tdei_my_project_group_roles` does the same and reports overflow instead of paging. `allGroups` job scans and name resolution miss groups past 50. | Page until `X-Total-Count` / short page, with a hard cap. | Open |
| **Medium** | `src/intents/semantic-intent-module.ts` job listing | Concurrency / tokens | `tdei_list_jobs` fans out 5 groups at a time, but each group pages sequentially (up to 20 × 50). Returned `jobs` are full records (`request_input`, `response_props`, progress). `allGroups` can issue hundreds of GETs and dump bulky JSON. | Stop paging a group once `jobId` is found (already done) and once the display window + summary can be computed. Project job rows to status/type/message/progress/ids. | Open |
| **Medium** | `src/intents/semantic-intent-module.ts` place search; `src/adapters/nominatim-place-resolver.ts` 22–23, 46 | Latency | Place search is sequential: name, then city, then geocode, then bbox. Nominatim is globally serialized at 1 req/s (`minIntervalMs`). Concurrent place lookups queue behind that slot. | Keep the 1 rps policy. Skip city search when name already returned rows (already done). Cache geocode results at process level (already on the shared `places` instance in HTTP). | Open |
| **Medium** | `src/tdei-user/composite-client.ts`; `src/openapi/openapi-mcp-client.ts`; `src/http.ts` | Startup | HTTP starts listening **without** loading the spec. The first `tools/list` / tool call downloads and `SwaggerParser.dereference`s the spec (core + user API sequentially). `writeCachedSpec` then `JSON.stringify`s the full document with sync fs. | Prefetch/compile specs during `serveHttp` listen. Load core and user specs in parallel. Write the disk cache asynchronously. | Open |
| **Medium** | `src/http.ts` 154–157 | Memory | `readBody` concatenates the entire request with no size limit. A large JSON-RPC body is copied into a string, parsed, then copied again into a `Request`. | Cap body size (for example 1 MB) and reject oversized POSTs. | Open |
| **Medium** | `src/analytics/instrument.ts` 4–10, 25–38 | CPU / memory | After a tool already serialized its result, analytics `JSON.stringify`s args and the full result again just to count bytes. Large list payloads pay an extra full copy. | Measure `content[].text` length, or skip sizing when analytics is off (already skipped when no recorder). | Open |
| **Medium** | `src/intents/semantic-intent-module.ts` batch incline checks | Tokens | Batch incline checks attach the full tag-quality `metric` object on every row, including successes. | Return verdict fields only; include `metric` on failure or when the user asks for detail. | Open |
| **Medium** | `src/openapi/openapi-mcp-client.ts`; `src/tdei-shared/register-openapi-tools.ts` | Memory / tokens | Raw tools `response.text()` the full upstream body, parse it, stringify it, then `truncateText` at 256 KB. Geometry-heavy tools (`get_task_geojson`, `get_changeset_adiff`, dataset downloads if exposed) can allocate far more than they return. | For known large GETs, stream or refuse with a client-download instruction. Keep the 256 KB cap. | Open |
| **Low** | `src/server.ts`; `src/http-semantic-server.ts` | Tokens | Login/logout aliases (`tdei_login`, `tdei_authenticate`, `tdei_logout`) duplicate schemas in `tools/list`. Auth tools are hidden from the live catalog in some paths, but aliases still exist on the server object. | Keep one canonical name; document aliases in instructions only. | Open |
| **Low** | `src/openapi/openapi-mcp-client.ts`; `src/http.ts` | CPU | Spec refresh compares tools with `JSON.stringify` of the full tool list every 15 minutes. | Compare a hash of operation name + path + method. | Open |
| **Low** | `src/mcp/errors.ts` 219–252 | Tokens | 256 KB output cap is a useful backstop, but truncation can cut JSON mid-structure and still send a large payload to the model. | Prefer structured projection before stringify so truncation is rare. | Open |

### Confirmed vs needs profiling

**Confirmed from code**

- Per-request `SemanticIntentModule` on HTTP, so TTL caches do not survive.
- Dataset scans at page size 10, sequential.
- TCAT path already trimmed; `findDatasets` project-group/service scans now trim as well.
- OpenAPI pretty-print vs semantic compact JSON.
- Feedback download buffers the full export.
- Semantic client: 15s timeout, no retry.
- Project-group helper reads only 50 rows.
- HTTP does not preload the spec at listen.
- Global `fetch` (Node/undici) already pools connections; there is no per-call client construction.
- Token validation is cached 60s and coalesces in-flight probes (`src/auth/auth-manager.ts`).
- Job and incline fan-out already use bounded concurrency of 5 (`mapWithConcurrency`).
- Spec compile is cached (`compiledSpecCache`); concurrent first loads share one promise (`ensureLoaded`).

**Hypotheses (need runtime measurement)**

- Live `GET /api/v1/datasets` record size (geometry vs metadata) on prod groups.
- Wall time of `SwaggerParser.dereference` on the real specs.
- Cost of per-request tool registration vs upstream API time.
- Whether 15s is enough for `quality-metric/tag` on large OSW datasets.
- Event-loop delay from `JSON.parse` of 50-row dataset pages under concurrent users.
- Whether Node keep-alive to `api*.tdei.us` is actually reused behind the gateway’s egress.

No `requests` / sync dataset I/O was found on the tool hot path. Sync fs on the hot path is mainly `loadConfigFile`, spec disk cache, and auth relay PID reads.

## 3. Quick wins (low effort, high impact)

1. **Raise `DATASET_SCAN_PAGE_SIZE` from 10 to 50** (`semantic-intent-module.ts` 482–484). Same API, ~5× fewer round trips for `tdei_find_datasets` and `tdei_get_tcat_qa_reports`.
2. **Trim `findDatasets` scan records** the way TCAT already does. Protects the 96 MB child heap. **Done** in this change.
3. **Share the semantic `readCache` at process level** on HTTP so the 60s scan cache actually works across tool calls.
4. **Stop pretty-printing OpenAPI results** (`openapi-result-decoder.ts` 78). Immediate token reduction on every raw tool.
5. **Do not download feedback exports on the server** (`downloadFeedbacks`). Return curl only; the body is already discarded except for a 4 KB preview.

## 4. Deeper refactors

1. **HTTP server lifecycle** — Keep one compiled tool catalog / `McpServer` per process. Per-request work should be bearer binding (`requestBearer`) and analytics context, not re-registering dozens of tools.
2. **Process-level read cache** — Project groups, versions, capabilities, and dataset scans keyed by token hash, with in-flight dedupe (the current `cached()` design, but not tied to a per-request module).
3. **List projections** — Dataset, job, and OpenAPI list tools should return table-oriented rows. Full records belong on detail tools.
4. **Instruction budget** — Core + workspace instructions are ~7k tokens each, plus ~10k tokens of semantic descriptions, before OpenAPI tools. Deduplicate pagination/auth/file-transfer prose.
5. **HTTP client policy** — One shared timeout/retry policy for semantic and OpenAPI GETs; longer timeout for tag-quality; optional undici pool metrics.
6. **Startup** — Prefetch specs at listen, load core + user specs in parallel, async disk cache write.

## 5. Measurement plan

Record a baseline on the same child heap cap (`--max-old-space-size=96`).

**Startup**

```bash
# HTTP listen vs first tools/list
/usr/bin/time -p node dist/index.js --transport=http --port 3000
# then time the first initialize + tools/list
```

Log `Date.now()` around `loadOpenApiDocument`, `compile`, and first `attachOpenApiTools`.

**Per-request overhead**

```bash
# tools/list and a cheap tool (tdei_get_system_info) — 50 sequential, then 20 concurrent
# Compare p50/p95 with a stubbed fetch so upstream time is ~0
```

Enable `TDEI_LOG_API_KEY` and use the existing `tool call ... ms=` lines (`src/mcp/tool-call-log.ts`).

**Dataset scan**

- Call `tdei_find_datasets` with a large `projectGroupId`.
- Watch existing logs: `dataset scan page=... heapUsedMB=...` (`semantic-intent-module.ts` 1804–1805).
- Record pagesRead, heap peak, wall time.
- Repeat the same call within 60s on HTTP: today it should rescan; after a process-level cache it should not.
- The 4,000-record fixture in `test/tcat-scan-memory.test.ts` is the local heap check: listing scans should stay in the same ~20–32 MB band as the TCAT scan.

**Payload size**

```bash
# Capture tools/call result length for:
# tdei_find_datasets (limit 10 and 50)
# listDatasetFiles if raw tools are exposed
# a workspace get_task_geojson
```

Compare compact vs pretty-printed OpenAPI output size.

**Concurrency / event loop**

```bash
node --trace-event-categories v8,node,node.async_hooks dist/index.js --transport=http --port 3000
# or: node --cpu-prof
```

Fire 10 concurrent `tdei_find_datasets` scans and watch heap + event-loop delay (`monitorEventLoopDelay`).

**Retries / timeouts**

- Point `TDEI_API_URL` at a local stub that returns 503 twice then 200: semantic tools should currently fail; OpenAPI GETs should succeed.
- Stub a 20s tag-quality response: semantic path should abort at 15s.

**Gateway memory**

```bash
# under multi-serve, scan a large group and watch child RSS
ps -o rss,command -p <child-pid>
```

Fail the run if heap approaches 96 MB.
