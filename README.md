# TDEI-MCP

Connect an MCP-compatible AI client to the TDEI API using natural-language-oriented tools. Local stdio mode loads raw API tools from the TDEI OpenAPI specification and executes them directly in TypeScript. Hosted Streamable HTTP mode is a Node server that keeps a shared SSO session: clients connect with no hardcoded token, sign in via the `tdei_sso_login` MCP tool, and call TDEI with the session access token. Strict per-request Bearer auth remains available as an opt-in.

The transport-neutral OpenAPI module can also build a separate MCP server for another specification. See [Reusing the OpenAPI MCP core](docs/openapi-mcp-core.md).

The default configuration uses the **TDEI development environment**. You need an account with access to that environment; downloading the repository does not create an account or grant API permissions.

## Quickstart (npx)

```bash
npx -y tdei-mcp init
```

This checks Node.js ≥22, asks for your TDEI environment (dev / stage / prod / custom URL — one per
setup), verifies the MCP server, and writes the `tdei` entry into your MCP
client config (Codex / Claude Desktop / VSCode / Custom-manual). The default
SSO callback uses registered port 8765; if it is busy, setup stops with recovery
instructions instead of silently choosing an unregistered callback. Re-run any
time; only the `tdei` entry is touched and an existing client config is backed
up before replacement. To move an existing setup to another environment:

```bash
npx -y tdei-mcp switch base-url
```

Then restart your MCP client (tokens live in server memory). Manual setup is
documented under Advanced below.

### Connecting to a hosted (remote) server

If someone runs the HTTP server for you (e.g. `http://192.168.50.11:3000`),
point your client at it instead of launching a local server — no tokens are
stored in the config; you sign in later via `tdei_sso_login`:

```bash
npx -y tdei-mcp init --remote http://192.168.50.11:3000/mcp --client codex
```

`--client` accepts `codex`, `claude` (Claude Desktop), or `vscode`. For OpenCode, Claude Code CLI, or a one-liner
on the client machine, the server also serves install scripts — see
`GET /mcp/setup` (sh for macOS/Ubuntu, `.ps1` for Windows PowerShell).

## Requirements

- **Node.js 22** and pnpm. Check with `node --version` and `pnpm --version`.
- An MCP client that can launch a local **stdio** server, such as Codex. Generated API tool definitions are loaded during MCP initialization so clients see them in the initial catalogue; invoking them still requires SSO.
- Access to TDEI through its browser-based SSO login.
- Internet access to install dependencies, download the OpenAPI specification, and contact TDEI.

## Advanced: manual setup from a checkout (developers only)

If you installed via `npx -y tdei-mcp init`, skip this section — `init` already
wrote your client config with the environment inline and there is no `.env` to
manage. The steps below are only for running from source.

## 1. Download and install

On this repository's GitHub page, choose **Code → Download ZIP**, extract it, and open a terminal in the extracted project folder. Alternatively, copy the repository's clone URL from **Code**, clone it with Git, and enter the cloned folder.

Run these commands from the folder containing `package.json`:

```bash
pnpm install --frozen-lockfile
```

`pnpm install --frozen-lockfile` installs the dependency versions recorded in `pnpm-lock.yaml`.
The recommended init flow below writes the required environment into the MCP
client config, so it does not need a `.env` file. For the manual fallback only,
copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell),
edit it once, and keep it private. The callback URL must exactly match the URI
registered for the `tdei-mcp` client, and its port must be free locally.

## 2. Build (checkout only — `init` users skip this)

```bash
pnpm build
```

This creates `dist/index.js`, the entry point your MCP client will launch. Rebuild after changing files in `src/` or downloading an updated version of the source. The `.env` values below are only needed for the manual fallback — `init` writes them inline in the client config.

## 3. Connect your MCP client

The recommended checkout setup uses the same verified init flow as the npm package:

```bash
node dist/index.js init --client codex --env dev
```

Use `--env stage`, `--env prod`, or `--url https://your-tdei-host` as needed.
The command detects the checkout, verifies `dist/index.js` through MCP
`initialize` and `tools/list`, writes a default ignored `tdei.config.json` when
missing, backs up an existing Codex config to `config.toml.tdei.bak`, and then
writes an absolute Node + `dist/index.js` stdio entry. Restart Codex afterward.

To keep separate source-checkout settings for each environment, create ignored
local files that set only the API origin; the spec URL and SSO callback use built-in defaults:

```bash
printf 'TDEI_API_URL=https://api-dev.tdei.us\n' > .env.dev
printf 'TDEI_API_URL=https://api-stage.tdei.us\n' > .env.staging
printf 'TDEI_API_URL=https://api.tdei.us\n' > .env.prod
```

Then select the file Codex should use:

```bash
node dist/index.js init --client codex --env-file .env.dev
```

The generated entry stores the absolute file path and launches Node with
`--env-file` before `dist/index.js`. To change environments, rerun `init` with
`.env.staging` or `.env.prod`, then restart Codex. The `.env.*` files are
excluded by `.gitignore`; do not commit them.

The manual configuration below is a fallback. Configure your client to start
the connector with Node.js and explicitly load `.env`. The application does not
load `.env` on its own; `pnpm start` and `pnpm dev` use only the environment
already supplied to their process.

### Codex

Add this entry to `~/.codex/config.toml`, replacing both absolute paths with paths on your machine:

```toml
[mcp_servers.tdei]
command = "/absolute/path/to/node"
args = ["--env-file=.env", "dist/index.js"]
cwd = "/absolute/path/to/TDEI-MCP"
startup_timeout_sec = 120
tool_timeout_sec = 120
```

Find the Node.js executable with `command -v node` on macOS/Linux or `(Get-Command node).Source` in PowerShell. Set `cwd` to the folder you actually extracted or cloned; ZIP downloads may include a branch name in the folder name. On Windows, use forward slashes in TOML paths, for example `C:/projects/TDEI-MCP`.

Codex also supports a project-scoped `.codex/config.toml` for trusted projects. See the [official Codex MCP documentation](https://developers.openai.com/codex/mcp/) for configuration details.

Restart your Codex session after saving the configuration. In the Codex terminal interface, use `/mcp` to check the connection.

#### Codex Desktop drops the tdei tools

Codex Desktop can rewrite `~/.codex/config.toml` on startup or settings changes and remove custom MCP servers, including `tdei`. This connector cannot prevent that rewrite.

If `/mcp` no longer lists `tdei`, or a chat says tdei-mcp tools are unavailable:

1. Re-run the **same** init command you used originally, for example:

   ```bash
   tdei-mcp init --client codex --env dev
   node dist/index.js init --client codex --env-file .env.dev
   ```

   Use `--env-file .env.staging` or `.env.prod` when that is how this checkout was configured.

2. Fully quit and reopen Codex, then start a **new** chat so it reloads the MCP catalogue.
3. Call `tdei_sso_login` again. Access tokens live in server memory and do not survive a Desktop rewrite or restart.

#### Claude Desktop drops the tdei tools

Claude Desktop can rewrite `claude_desktop_config.json` on startup, settings changes, or connector sync and remove custom MCP servers, including `tdei`. This connector cannot prevent that rewrite.

If the tdei tools disappear:

1. Re-run the **same** init command you used originally, for example:

   ```bash
   tdei-mcp init --client claude --env dev
   node dist/index.js init --client claude --env-file .env.dev
   ```

2. Fully quit and reopen Claude Desktop, then start a **new** chat.
3. Call `tdei_sso_login` again. Tokens are in-memory.

#### VS Code drops the tdei tools

If the tdei tools disappear from VS Code, the workspace entry in `.vscode/mcp.json` may be missing. Restore it with the same init command (`--client vscode`), reload the window, and run `tdei_sso_login` again.

### Other local MCP clients

Use your client's stdio server settings with these values:

| Setting   | Value                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| Command   | Absolute path to the Node.js executable                                                                              |
| Arguments | `--env-file=/absolute/path/to/project/.env` and `/absolute/path/to/project/dist/index.js`, as two separate arguments |
| Transport | stdio                                                                                                                |

The client process needs only Node.js and network access to the configured specification and API URLs.

### STDIO vs manual start

**STDIO** is started automatically by your MCP client (Codex, Claude Desktop, VS Code, etc.) after `init` writes the client config. Do not run `node dist/index.js` yourself for stdio — with a terminal attached it exits and tells you to use HTTP or `init`.

For a non-blocking stdio handshake check, run `pnpm check:stdio`. **Manual start** is only for Streamable HTTP (see below).

### HTTP mode (Streamable HTTP, session SSO)

One process serves one transport. HTTP mode serves no STDIO; STDIO mode opens no port.

Run:

    node --env-file=.env dist/index.js --transport=http --port 3000

By default the server keeps a shared SSO session and no Bearer is required:
connect your MCP client, call the `tdei_sso_login` tool, open its `loginUrl`
in a browser, and complete SSO. The browser returns to this server's
callback and the page says login complete. Signed-out calls to API tools
return `TDEI_SSO_REQUIRED` naming `tdei_sso_login` remediation.
In HTTP mode `TDEI_SSO_CALLBACK_URL` may be a registered `https://` URL (plus
`http://127.0.0.1/` for local dev); it must be pre-registered for the
`tdei-mcp` client or SSO returns 400. Plain HTTP locally; terminate TLS at a
reverse proxy for public `https`.

Strict per-request Bearer mode is still available via
`--require-bearer-auth` (or `TDEI_REQUIRE_BEARER_AUTH=1`): every request must carry
`Authorization: Bearer <access_token>` from the same TDEI SSO protocol (login
page, token exchange, refresh endpoints unchanged). That mode holds no
sessions and no refresh tokens — it validates the Bearer per request and
cannot refresh on the client's behalf. Missing, bad, or expired Bearers
return 401 naming `tdei_sso_login` remediation.

Example (Bearer mode):

    curl -i -X POST http://127.0.0.1:3000/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "Authorization: Bearer <token>" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

#### Client setup scripts (remote HTTP)

A running HTTP server advertises one-line installers for client machines so
no token is ever written to disk. Each server is registered under its
`name` from `mcps.json` (for example `tdei-core-dev`), so one client can
keep dev, staging, production, and workspace side by side. A single-server
install with no name still uses `tdei`. `GET /mcp/setup` prints the catalogue:

macOS / Ubuntu (needs `sh` + `node`):

    curl -fsSL http://127.0.0.1:3000/mcp/setup/codex | sh          # Codex (~/.codex/config.toml)
    curl -fsSL http://127.0.0.1:3000/mcp/setup/opencode | sh       # OpenCode (~/.config/opencode/opencode.json)
    curl -fsSL http://127.0.0.1:3000/mcp/setup/claude-cli | sh     # Claude Code CLI (~/.claude.json)
    curl -fsSL http://127.0.0.1:3000/mcp/setup/claude-desktop | sh # Claude Desktop (claude_desktop_config.json)
    curl -fsSL http://127.0.0.1:3000/mcp/setup/vscode | sh         # VS Code (User/mcp.json)
    curl -fsSL http://127.0.0.1:3000/mcp/setup/cursor | sh         # Cursor (~/.cursor/mcp.json)

Windows (PowerShell 5.1+ with `node` on PATH — same targets, `.ps1` suffix):

    Set-ExecutionPolicy Bypass -Scope Process -Force; irm http://127.0.0.1:3000/mcp/setup/codex.ps1 | iex

Update / reinstall (MCP broken, e.g. after the server moved — safe to
re-run, replaces only that server's entry, named from `mcps.json` such as
`tdei-core-dev`, then restart the app and start a new chat):

    curl -fsSL http://127.0.0.1:3000/mcp/setup/update/codex | sh   # swap in your client; .ps1 on Windows

Uninstall (removes only that server's entry, such as `tdei-core-dev`, and keeps every other entry):

    curl -fsSL http://127.0.0.1:3000/mcp/setup/uninstall/codex | sh

Clean up (removes **every** `tdei` / `tdei-*` entry — `tdei`, `tdei-core-dev`,
`tdei-core-production`, `tdei-workspace-dev`, … — from the chosen client and
keeps all other MCP servers; Claude Code's per-project entries are included).
Use a client name, or `all` to sweep every supported client on the machine:

    curl -fsSL http://127.0.0.1:3000/mcp/setup/cleanup/claude-desktop | sh
    curl -fsSL http://127.0.0.1:3000/mcp/setup/cleanup/all | sh       # .ps1 on Windows

Combined install (the core and the workspace connector of one environment in a
single command). The gateway page lists `tdei-*-dev`, `tdei-*-staging` and
`tdei-*-production` first; each adds `?with=<workspace entry>` to the core
server's installer, so install / update / uninstall all handle both entries
(quote the URL):

    curl -fsSL 'https://<gateway>/tdei-core-dev/mcp/setup/claude-desktop?with=tdei-workspace-dev' | sh

One command that detects the installed clients itself. It runs this repository
straight from GitHub (no npm publish); the status pages pin it to the deployed
commit, for example `github:TaskarCenterAtUW/TDEI-MCP#<sha>`, and `#dev` is the
fallback. The first run installs dependencies and compiles `dist/` through the
`prepare` script, so it takes a minute. `--env` picks dev, stage or prod, and
both connectors are installed unless `--profile core|workspace` is given. Set
`TDEI_NPX_PACKAGE` to change the package spec the pages show (see
[Distributing the setup CLI on npm](#distributing-the-setup-cli-on-npm)):

    npx -y github:TaskarCenterAtUW/TDEI-MCP#dev setup --env dev
    npx -y github:TaskarCenterAtUW/TDEI-MCP#dev setup cleanup      # remove every tdei / tdei-* entry

The GitHub spec is a fallback, not the recommended distribution. It needs git
and a TypeScript build on the client machine, and npm 10 (bundled with Node 22)
cannot install a full-SHA git spec for a package with a `prepare` script — the
`GitFetcher requires an Arborist constructor` error. The pages therefore pin a
12-character commit prefix. The standard install path is the npm registry, see
below.

#### Distributing the setup CLI on npm

Publishing the package makes the installer the same one-line command every Node
CLI uses, on every npm version, with no git and no client-side build:

    npx -y tdei-mcp@0.1.0 setup --env dev

`.github/workflows/publish.yml` publishes on a `v*` tag (or a manual dispatch)
with npm trusted publishing and a provenance attestation, so no long-lived
`NPM_TOKEN` is stored. One-time setup, done by whoever owns the npm package:

1. Claim the `tdei-mcp` name (it is currently unregistered) or change `name` in
   `package.json` to a scope you own, then update the workflow's package name.
   The very first publish has to come from a maintainer's machine
   (`pnpm build && npm publish --access public`, logged in with 2FA); npm only
   offers trusted-publisher settings once the package exists.
2. On npmjs.com: package → Settings → Trusted publisher → GitHub Actions,
   repository `TaskarCenterAtUW/TDEI-MCP`, workflow `publish.yml`. From then on
   the workflow publishes with OIDC and no stored token.
3. Bump `version` in `package.json`, then `git tag v<version> && git push origin v<version>`.
   The workflow refuses a tag/version mismatch and refuses to overwrite an
   existing version.

Then point the gateway at the published version so its pages and error messages
switch automatically: set `TDEI_NPX_PACKAGE=tdei-mcp@<version>` in the gateway
environment (`docker run -e ...`, the Container App env, or the
`TDEI_NPX_PACKAGE` repository variable read by the deploy workflow). Until it is
set, pages keep the pinned git fallback. A bare `tdei-mcp` is also accepted, but
pinning the exact version keeps the CLI aligned with the deployed gateway.

Fix-it flow for a colleague: 1) run the update command, 2) fully restart the
app (Desktop: Cmd+Q / File > Exit — closing the window is not enough), 3) start a NEW chat and approve the TDEI sign-in when the first tool call asks. Still broken?
Uninstall, restart, reinstall.

After running a script, start the MCP client and ask it to use any TDEI tool.
Tools are listed without signing in; the first call that needs it starts the
TDEI sign-in (Claude Code: run `/mcp` and authenticate the server if no prompt
appears). Approve the browser login — the browser returns to this server, the
page says login complete, and the call is retried. No callback URL is pasted
back into the client. The `tdei_sso_login` tool exists only on single-user
servers (stdio, or a loopback server without a gateway).

### Docker deployment

Build the image (multi-stage; ships compiled `dist/` plus Node 22 and nginx):

```bash
docker build -t tdei-mcp:http .
```

Run it with your SSO configuration. The container runs the gateway (nginx +
all `mcps.json` children) on port `3000`:

```bash
docker run --rm -p 3000:3000 --env-file .env tdei-mcp:http
```

Override the public port with `-e` (explicit env beats the image default;
keep it clear of the `mcps.json` child ports, default `3001+`):

```bash
docker run --rm -p 4000:4000 -e PORT=4000 -e TDEI_SSO_CALLBACK_URL=https://mcp.example.com/callback --env-file .env tdei-mcp:http
```

Smoke check from the host (expect `401 TDEI_SSO_REQUIRED` — proof the server is up and enforcing Bearer auth):

```bash
curl -i -X POST http://127.0.0.1:3000/tdei-core-dev/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### Multiple MCP servers + gateway (mcps.json)

One `mcps.json` declares N servers; each gets its own port and `/<slug>/mcp`
base path. The repo ships a dev default — copy the example to customize:

Every server shares one browser SSO callback,
`http://127.0.0.1:8765/callback` (`ssoCallbackPort`), because Keycloak registers
a single redirect URI for the `tdei-mcp` client. Per-server `ssoCallbackUrl`
overrides are accepted only when they match; the loader rejects files that would
split the callback across ports, since those URIs are not registered and fail
with `Invalid parameter: redirect_uri`.

Server instructions are profile-specific. `tdei-core-*` servers (dev, staging,
and production) advertise the same core data instructions, while
`tdei-workspace` advertises workspace/tasking instructions. Login, client-side
file upload/download, caching, and presentation rules are shared by every
profile. The profile is derived from the server name (or API host) and can be
forced with `"profile": "core" | "workspace"` per server in `mcps.json`.

```bash
cp mcps.example.json mcps.json   # then edit names/apiUrls
```

Node children only (no gateway) — one child process per server, ports
auto-increment from `basePort`:

```bash
pnpm build
pnpm start:multi -- --file mcps.json   # dev: pnpm dev:multi
# tdei-core-dev -> http://127.0.0.1:3001/tdei-core-dev/mcp, staging -> :3002, ...
```

Full gateway — node children plus an nginx path-based reverse proxy:

```bash
pnpm deploy:node    # host-local: nginx + children, no Docker (needs nginx installed)
pnpm deploy:docker  # single image: build + run container (needs Docker)
pnpm deploy:docker:down  # stop and remove the container
```

Both serve the same thing on `http://127.0.0.1:3000/` (`$PORT` overrides,
keeping it clear of the `mcps.json` child ports, default `3001+`):
a landing page with live per-server status cards and an install-command
builder, `POST :3000/<slug>/mcp` (MCP JSON-RPC), `GET :3000/<slug>/health`,
`GET :3000/auth/callback` (browser SSO return), and installers at
`:3000/<slug>/mcp/setup/...`. The nginx routes are regenerated from the
effective `mcps.json` on every boot, so editing it and restarting is enough.

The Docker image is self-contained (`Dockerfile`), so the existing
`Deploy dev` workflow ships the full gateway to Azure Container Apps with no
workflow change — the Container App's ingress target port just has to match
`$PORT` (default `3000`). Keep the app at one replica: the SSO session lives
in the child process that receives the browser callback.

Gateway sign-in uses MCP OAuth. Cursor (and any other client that follows
the remote MCP login challenge) stores the TDEI access token and sends it
on every tool call, so a different gateway process can still serve the call.
Keycloak must have `http://127.0.0.1:8765/callback` registered as a valid
redirect URI for the `tdei-mcp` client, so the client installer starts a relay
that forwards the browser to `https://<host>/auth/callback`. Reconnect the MCP server after deploy and
approve the browser login. The in-memory `tdei_sso_login` session is still
only on the process that received it.

Verify every configured server over real MCP transport (handshake,
`tools/list`, signed-out-safe auth calls):

```bash
node --import tsx scripts/multi-transport-check.ts --file mcps.json
```

Browser SSO finishes when Keycloak returns to `http://127.0.0.1:8765/callback`
and the local relay delivers that to the gateway. The MCP client then receives
the access token and attaches it to later tool calls. Re-run the client
installer after deploy so the relay is listening, then reconnect the server.

## 4. Verify and use the connection

Both transports expose the common semantic tools:

| Tool                                  | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tdei_find_datasets`                  | Find datasets by name, city, explicit bbox, configured place-to-bbox fallback, project group or service; project-group/service listings scan every page and return the latest unique version per dataset name (`latestPerName:false` shows every version). Also supports deterministic latest sorting, exact `tdeiDatasetId` lookup, and recent-upload filtering via `uploadedAfter`/`uploadedWithinDays`.                                                                       |
| `tdei_get_dataset_details`            | Dataset details by exact id (status/release); incline presence is not in metadata — use `tdei_check_dataset_incline` (sync Sidewalk/incline tag-quality metric) for an automatic verdict.                                                                                                                                                                                                                                                                                        |
| `tdei_compare_datasets`               | Read-only comparison of two datasets: metadata, lineage, bounding box and (OSW) entity totals per type; geometry-level diffs are not available from the API.                                                                                                                                                                                                                                                                                                                     |
| `tdei_get_tcat_qa_reports`            | Read-only QA/QC report inventory for a project group/service: scans every dataset page, keeps the latest version per dataset name, and returns the TCAT report links, report codes and pipeline/tract fields from `custom_metadata`, plus missing-report counts. With `execution: "client"` it returns a command (Node 18+) that runs the same scan on your machine and writes a CSV. Different from `tdei_generate_quality_report`, which creates a report job for one dataset. |
| `tdei_download_dataset`               | Build a hands-free client-side curl that downloads a dataset ZIP into the user-connected folder. The MCP server never writes files, touches bytes/tokens, or relays data: it resolves the id + data type and returns a `curlCommand` with the caller's own bearer already embedded. The assistant executes it on the client machine directly against the TDEI backend.                                                                                                           |
| `tdei_get_my_identity`                | Identity/roles decoded from the SSO JWT (TDEI has no roles endpoint).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tdei_list_jobs`                      | Jobs with project-group fan-out plus `jobId`/`status`/recent-date filtering.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tdei_list_services`                  | List services by text, project group, or service type.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_list_my_project_groups`         | Lists project groups via authenticated `GET /api/v1/project-groups` (`listProjectGroups`). On stdio this uses direct TDEI HTTP with the SSO bearer.                                                                                                                                                                                                                                                                                                                              |
| `tdei_validate_dataset`               | Ask for missing inputs, then execute a hands-free curl on the CLIENT machine to validate OSW/Flex/Pathways data (bytes go straight to the TDEI backend; one line, caller's bearer already embedded).                                                                                                                                                                                                                                                                             |
| `tdei_upload_dataset`                 | Collect all required target and metadata fields, then execute a hands-free curl on the CLIENT machine to upload (bytes go straight to the TDEI backend; one line, caller's bearer already embedded).                                                                                                                                                                                                                                                                             |
| `tdei_publish_dataset`                | Publish a dataset release (`publishOswFile`/`publishGtfsFlexFile`/`publishGtfsPathwaysFile`).                                                                                                                                                                                                                                                                                                                                                                                    |
| `tdei_delete_dataset`                 | Permanently delete a dataset. Requires `confirm:true`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_clone_dataset`                  | Clone a dataset into a target project group/service with new metadata. Requires `confirm:true`.                                                                                                                                                                                                                                                                                                                                                                                  |
| `tdei_edit_metadata`                  | Overwrite a dataset's metadata document. Requires `confirm:true`.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tdei_calculate_confidence`           | Confidence job for an OSW dataset, optional sub-region GeoJSON.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tdei_calculate_quality_intersection` | Intersection-quality job for an OSW dataset, optional polygon.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tdei_tag_quality_metric`             | Tag quality metrics on OSW elements via a tag-quality file.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tdei_generate_quality_report`        | Quality-report job for an OSW dataset.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_sanitize_dataset`               | Sanitize an OSW ZIP (correct invalid/unsupported values).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tdei_convert_osw`                    | Convert between OSW and OSM formats.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tdei_convert_pathways`               | Convert CAD DXF ZIP or an ArcGIS service into a Pathways draft.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tdei_self_merge`                     | Self-merge spatial entities within one OSW dataset.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tdei_spatial_join`                   | Spatial join between two OSW datasets (dimensions + join condition).                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tdei_union_datasets`                 | Union DS2 into DS1. Requires `confirm:true`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tdei_cut_dataset_bbox`               | Cut a dataset subgraph to a bounding box (`datasetBbox`).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tdei_tag_road`                       | Tag sidewalks in a target dataset with a source road network.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tdei_tag_incline`                    | Incline-tagging job for an OSW dataset.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tdei_check_dataset_incline`          | Sync Sidewalk/incline tag-quality check per dataset (no download, no job); single id or batch (`tdeiDatasetIds`, or group + `uploadedWithinDays`) with 5 parallel calls and an N-of-M summary.                                                                                                                                                                                                                                                                                   |
| `tdei_list_feedbacks`                 | List dataset-viewer feedbacks with optional filters.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tdei_get_feedback_summary`           | Feedback counts/overdue summary, optionally per project group.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tdei_download_feedbacks`             | Download feedbacks for a project group (CSV/GeoJSON preview).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tdei_submit_feedback`                | Submit viewer feedback for a dataset element.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tdei_update_feedback_status`         | Resolve/triage feedbacks (open/resolved + resolution).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_get_pm_tiles_url`               | PMTiles SAS URL for viewing a dataset.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_set_viewer_access`              | Dataset-viewer visibility preferences.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tdei_get_metrics`                    | Data/service/system metrics (service scope needs a project group).                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tdei_list_versions`                  | Supported data-standard versions for OSW/Flex/Pathways.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tdei_get_system_info`                | Capabilities plus supported API versions.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tdei_verify_email`                   | Send an email-verification link.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tdei_recover_password`               | Send a password-recovery link.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tdei_regenerate_api_key`             | Regenerate the TDEI API key (invalidates the old one). Requires `confirm:true`.                                                                                                                                                                                                                                                                                                                                                                                                  |

File bytes never go through MCP — no downloads, no uploads, no file writes/reads on the server. Dataset ZIPs download directly from the TDEI backend to the client machine via hands-free curl (`tdei_download_dataset`, raw `getOswFile`/`getGtfsFlexFile`/`getGtfsPathwaysFile`/`job-download` all return a `curlCommand` with the caller's own bearer embedded in that caller's response; the assistant executes it on the CLIENT machine), and uploads/validations also run as hands-free client-side curl directly against the backend, then poll with `tdei_list_jobs`. The gateway is never a relay; each caller only ever receives their own bearer.

Raw operation descriptions are augmented with connector runbooks in `src/tdei-core/tool-instructions.ts`: OSW/Flex/Pathways validate tools ask for a CLIENT-machine ZIP path and give the upload curl, `oswQualityReportGenerate` asks for a `tdei_dataset_id`, and `job_download` is used only after `tdei_list_jobs` reports `COMPLETED` to fetch `/api/v1/job/download/<job_id>`. Add new per-tool guidance to that map as more operations need instructions.

The optional `TDEI_GEOCODER_URL` enables forward-geocoding only after dataset name and city searches both miss. Use a Nominatim-compatible endpoint and an identifying `TDEI_GEOCODER_USER_AGENT`; operators using the public OpenStreetMap instance must follow its rate and caching policy.

Local stdio mode also exposes these connector-management tools while signed out:

| Tool                       | Purpose                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `tdei_auth_status`         | Report whether the SSO session is signed out, pending, or authenticated, including JWT identity (email, username, roles) when signed in. |
| `tdei_health`              | Report connector health: auth state, OpenAPI provider, spec reachability, callback port, and config. Read-only, safe signed-out.         |
| `tdei_sso_login`           | Start browser SSO and return the login URL.                                                                                              |
| `tdei_test_authentication` | Check for a usable SSO session token.                                                                                                    |
| `tdei_load_api_tools`      | Retry API tool loading after SSO succeeds.                                                                                               |
| `tdei_logout`              | Clear local tokens, reset the OpenAPI provider, and return the browser SSO logout URL.                                                   |

The connector starts signed out but discovers generated tools such as `listServices` for the initial catalogue. Call `tdei_sso_login`, open its `loginUrl` in a browser, and complete SSO before invoking them. Every API call obtains the current access token before calling TDEI.

Raw authentication operations generated from the OpenAPI specification are intentionally hidden. Use the connector's `tdei_sso_login`, `tdei_auth_status`, and `tdei_logout` tools for session management.

For a first check, ask your AI client:

> Call tdei_sso_login and give me the loginUrl. After I finish browser login, check tdei_auth_status and call listServices.

Ask for a health report any time, signed out or authenticated:

    {"ok": true, "auth": {"state": "authenticated"}, "openapi": {"loaded": true}, "spec": {"reachable": true, "latencyMs": 210}, "callback": {"portFree": true}}

Bad env fails fast before serving anything:

    {"code": "TDEI_CONFIG_INVALID", "errors": [{"var": "TDEI_API_URL", "rule": "must use HTTPS", "example": "https://api-dev.tdei.us"}]}

Successful setup means SSO succeeds, generated tools appear, and a permitted API call returns a response. Tool names and inputs come from the configured OpenAPI specification, so the client's tool descriptions are the reference for individual operations. Calls use your account's API permissions.

If loading fails, correct the underlying issue and call `tdei_load_api_tools`. If you changed `.env`, restart the connector first because configuration is read at process startup. Repeated or concurrent load requests do not register duplicate tools.

Tokens are kept in process memory. When a token needs renewal, the connector attempts a refresh. If refresh fails, a new browser SSO login is required.

`tdei_logout` clears tokens and resets the in-process OpenAPI provider while retaining registered tool definitions, then returns a `logoutUrl`. Open that URL in the same browser used for login to end the upstream SSO session. Call `tdei_sso_login` to authenticate again. To disconnect completely, disable the MCP entry or stop the connector through your client.

## Command line (`tdei`)

`tdei` calls a hosted TDEI MCP gateway from scripts and agents over Streamable HTTP. It needs Node 22+ and `curl`, and no local MCP server. It is built with this package (`pnpm build`, then `node dist/cli/main.js`, or the `tdei` bin when installed).

```bash
export TDEI_MCP_URL=https://<gateway>
tdei auth login --env dev
tdei tools list --env dev
tdei tools describe tdei_find_datasets --env dev
tdei call tdei_get_my_identity --env dev
```

- `--env` is `dev`, `staging` or `production` and has no default. `--server` is `core` (default) or `workspace`. `--url` overrides `TDEI_MCP_URL`; it must be `https` unless it is loopback.
- `tdei call <tool>` takes `--args '<json>'` or `--args-file <path>`. A tool not marked read-only needs `--yes`. `--yes` does not set a tool's own `confirm` argument.
- stdout is JSON only; messages go to stderr.
- `auth login` opens a browser and uses port 8765 for the sign-in relay, so nothing else may hold it. Tokens are kept in `~/.tdei/cli/`, readable by you only. `auth logout` deletes them but does not revoke them. For CI set `TDEI_TOKEN`.
- File transfers run `curl` on your machine, directly against the TDEI API. The token is passed in a temporary file only you can read, and a download replaces an existing file only if it succeeds.
- Long jobs return a `job_id`; poll with `tdei call tdei_list_jobs`.

| Exit code | Meaning                                              |
| --------- | ---------------------------------------------------- |
| 0         | Success                                              |
| 1         | The tool returned an error                           |
| 2         | Bad usage or arguments, or the tool needs more input |
| 3         | Sign-in required                                     |
| 4         | `--yes` required                                     |
| 5         | Server unreachable or protocol failure               |
| 6         | File transfer failed or was refused                  |

The gateway must run a version that marks read tools; an older one makes every call require `--yes`.

## Configuration reference

Values can be supplied through `.env` using Node's `--env-file` flag, or through your MCP client's environment settings. Existing process environment variables take precedence over values in the environment file.

| Variable                         | Required                                                              | Default / purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TDEI_API_URL`                   | No                                                                    | `https://api-dev.tdei.us` (the only value a typical stdio setup needs)                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `TDEI_SPEC_URL`                  | No                                                                    | Derived from `TDEI_API_URL` (`dev` / `stage` / `main` OpenAPI JSON on GitHub)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TDEI_SSO_CALLBACK_URL`          | No                                                                    | `http://127.0.0.1:8765/callback` (SSO `client_id` is always `tdei-mcp` in code — not an env var)                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TDEI_GEOCODER_URL`              | No                                                                    | Absent; Nominatim-compatible HTTPS `/search` endpoint for place-to-bbox fallback                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TDEI_GEOCODER_USER_AGENT`       | No                                                                    | Identifies this connector; set an operator contact when required by the provider                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TDEI_TRANSPORT`                 | No                                                                    | `stdio` (`stdio` or `http`; CLI `--transport=` overrides)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `TDEI_HTTP_HOST`                 | No                                                                    | `127.0.0.1` (HTTP mode listen host; CLI `--host=` overrides)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `TDEI_HTTP_PORT`                 | No                                                                    | `3000` (HTTP mode listen port; CLI `--port=` overrides)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TDEI_HTTP_BASE_PATH`            | No                                                                    | `/mcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `TDEI_EXPOSE_ALL_RAW_TOOLS`      | No                                                                    | unset (set `1` to also list raw OpenAPI operations that a `tdei_*` tool already covers. By default they are left out of the tool list to keep it short; workflows can still call them, and naming one in `endpoints.allow` also exposes it. The confirm-gated destructive operations `osw-union`, `deleteDataset`, `cloneDataset`, `editMetadata` and `regenerateApiKey` stay hidden even with `1` — the raw form bypasses the semantic `confirm:true` gate — and need an explicit `endpoints.allow` entry) |
| `TDEI_STATUS_PAGE_URL`           | No                                                                    | unset (the TDEI MCP status/install page of this deployment, for example `https://tdei-mcp-dev.proudbay-977f7717.westus.azurecontainerapps.io/`. Tools that need the companion server (workspace tools that need core data, core dataset tools used for workspace creation) tell the model to send the user there to install both servers when the other one is missing; when unset the note says to use the root URL of the host the server was installed from)                                             |
| `TDEI_USER_API_URL`              | No                                                                    | derived from `TDEI_API_URL` for the three TDEI core hosts (`portal-api-dev.tdei.us`, `portal-api-stage.tdei.us`, `portal-api.tdei.us`); `off` disables it; other hosts load nothing. Core servers load the TDEI User Management API as a second OpenAPI source (see below)                                                                                                                                                                                                                                  |
| `TDEI_USER_SPEC_URL`             | No                                                                    | `<TDEI_USER_API_URL>/api-docs/swagger.json` (the User Management API's OpenAPI document)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TDEI_OAUTH_SECRET`              | Gateway deployments (generate with `openssl rand -hex 32`; see below) | Long random secret that protects sign-in codes and the login cookie. Set the same value on every replica. If unset, a random per-process secret is used and a sign-in must finish on the instance that started it                                                                                                                                                                                                                                                                                           |
| `TDEI_PUBLIC_BASE_URL`           | No                                                                    | Auto-detected (`X-Forwarded-Proto` + `Host`; plain `http` for direct local requests). Set to the canonical public origin (e.g. `https://mcp.example.com`) when hosting behind a TLS-terminating proxy so installers and the status page advertise `https` URLs — MCP clients must be registered with the `https` URL, not the redirecting `http` one.                                                                                                                                                       |
| `TDEI_CORS_ORIGINS`              | No                                                                    | Empty (same-origin only; comma-separated allow-list)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TDEI_TLS_CERT` / `TDEI_TLS_KEY` | No                                                                    | Absent (plain HTTP; terminate TLS at a reverse proxy)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The API URL must use HTTPS. The spec URL and SSO callback are optional because they have defaults. The local SSO callback must exactly match the registered HTTP loopback URL when you override it.

## User Management API tools (core servers)

Each `tdei-core-*` server also loads the **TDEI User Management API** (the "portal API") as a second OpenAPI source, so project-group services, members and roles are available without a separate MCP entry. The workspace servers never load it.

| Environment | API origin                         | OpenAPI document                                         |
| ----------- | ---------------------------------- | -------------------------------------------------------- |
| dev         | `https://portal-api-dev.tdei.us`   | `https://portal-api-dev.tdei.us/api-docs/swagger.json`   |
| stage       | `https://portal-api-stage.tdei.us` | `https://portal-api-stage.tdei.us/api-docs/swagger.json` |
| prod        | `https://portal-api.tdei.us`       | `https://portal-api.tdei.us/api-docs/swagger.json`       |

The URLs are derived from the core host, or set per server with `userApiUrl` / `userSpecUrl` in `mcps.json` (shipped explicitly for the three core servers), or with `TDEI_USER_API_URL` / `TDEI_USER_SPEC_URL`. If the User API cannot be reached the core tools keep working and the log says why.

Exposed tools (named `portal_*` so operators can still deny them with `endpoints.deny`; `tdei_*` names bypass that filter): `portal_list_roles`, `portal_list_project_group_members`, `portal_create_service`, `portal_update_service`, `portal_set_service_active`, `portal_assign_project_group_roles`, `portal_revoke_project_group_roles`, `portal_list_referral_codes`, `portal_create_referral_code`, `portal_update_referral_code`, `portal_delete_referral_code`, `portal_get_referral_code`, `portal_set_project_group_viewer_settings`, plus the semantic `tdei_my_project_group_roles` (your project groups and roles; the user id comes from the sign-in token). Most write tools need the `poc` role in that project group; the descriptions say so.

Hidden by default (opt in with `endpoints.allow`, except credentials which are never exposed): operations covered by core tools (`getService`, `getProjectGroup`, `getUserProfile`), `TDEI_ADMIN`-only operations (project group create/update/deactivate, user search and download, application roles), and sign-in, registration and password operations. Registering an account stays on the TDEI Portal because it takes a password.

## Endpoint filtering and workflows (tdei.config.json)

Config path: `TDEI_CONFIG_PATH` env else `./tdei.config.json` in `cwd` (same dir as `.env`).
Missing or invalid file → stderr warning + fallback to full access, no workflows.
Run once to scaffold: the server writes a default `{mode:"all"}` file on first use —
edit it, then restart or call `tdei_reload_config` (additive; removals need restart).

`endpoints.mode`: `all` | `allow` (non-empty allow, empty deny) | `deny` (inverse).
Match key is the exact operationId (`listServices`, `cloneDataset`, ...). `tdei_*`
and connector-managed auth ops are never filtered. See `tdei.config.example.json`;
editors get completion via `tdei.config.schema.json`.

Workflows are linear `workflow_*` tools: each step calls one REST operation in order,
`ask[]` becomes required input, `{{user.*}}` / `{{steps.<id>.output.<path>}}` thread
values, failure aborts with a transcript. File bytes never move through the MCP
server: `getOswFile` / `job-download` steps return a `curlCommand`
the LLM runs on the client machine (same as `tdei_download_dataset`), and
file-upload steps are rejected in v1. First built-in example:
`workflow_download_osw_dataset_bundle` (listProjectGroups → listDatasetFiles →
getOswFile → listJobs → job-download).

## Gateway log API

The hosted gateway can serve its own recent logs. It is off unless `TDEI_LOG_API_KEY` is set to 32 hex characters (`openssl rand -hex 16`).

```bash
curl -H "X-API-Key: $TDEI_LOG_API_KEY" "https://<gateway>/logs?lines=500&contains=504"
```

Query parameters: `lines` (default 500, maximum 5000), `contains` (case-insensitive text), `since` (ISO 8601 UTC time). Tokens, passwords and email addresses are redacted. Each tool call and TDEI API call adds one line:

```
<time> [tdei-core-production] [info] tool call name=… status=ok|error ms=… client=… user=…
<time> [tdei-core-production] [info] api call tool=… method=GET path=/api/v1/… status=200 ms=… client=… user=…
```

`user` is a keyed hash of the caller's email. Find whose it is with `TDEI_LOG_API_KEY=<key> pnpm exec tsx scripts/log-user-tag.ts <email>...`; rotating the key changes every tag. nginx error lines are included when the key is set at container start. Lines are held in memory, so they are lost when the container restarts or scales to zero.

## Troubleshooting

| Symptom                                                                          | What to check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx` fails with `GitFetcher requires an Arborist constructor to pack a tarball` | The command pins a full 40-character commit SHA and npm 10 cannot install it (npm/cli#6723). Use `#dev`, or copy the current command from the connector's status page — it pins a 12-character abbreviated SHA that works.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `.env` or `dist/index.js` cannot be found                                        | Verify the project path and `cwd`; create `.env` and run `pnpm build`. For clients without `cwd`, use absolute argument paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| SSO login is required                                                            | Call `tdei_sso_login` and open the returned `loginUrl`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Callback port is already in use                                                  | Only one process can hold the shared Keycloak redirect port 8765 at a time. Run `lsof -nP -iTCP:8765` to see the holder. On macOS, setup registers the TDEI relay with launchd, which holds the port and starts the relay only when a sign-in connects; on Linux and Windows it is a login-time service (systemd user unit or Task Scheduler) that is always listening. Set `TDEI_NO_AUTOSTART=1` to skip that (the relay then exits after 10 minutes idle). A different backend such as TDEI-Orchestrator must bind 8765 itself during its own login: run `node ~/.tdei-mcp/sso-callback-relay.cjs --remove-autostart`, stop the relay, then retry. Re-run setup to re-enable autostart. |
| SSO redirect returns 400 (`Invalid parameter: redirect_uri`)                     | `tdei_sso_login` preflights the login URL and returns this diagnosis instead of a dead-end browser page. The URI must be registered on the Keycloak client: admin console → realm `tdei` → Clients → `tdei-mcp` → Settings → add `http://127.0.0.1:8765/callback` to **Valid redirect URIs** (and **Valid post logout redirect URIs**) in each environment (dev, stage, prod).                                                                                                                                                                                                                                                                                                            |
| Only connector-management and semantic tools appear in stdio                     | Raw-tool discovery failed. Inspect the server logs, network access, and the specification URL, then restart the MCP client.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| First load times out                                                             | Check network access to the specification URL. Retry `tdei_load_api_tools`; increase your client's tool timeout if necessary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| An API call returns a permission error                                           | Check that your TDEI account has access to the requested operation and resources in the selected environment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| URL validation fails                                                             | Ensure `TDEI_API_URL` (and any `TDEI_SPEC_URL` override) is a valid absolute URL beginning with `https://`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TDEI_SSO_REQUIRED`                                                              | Call `tdei_sso_login` and open the returned `loginUrl`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `TDEI_TOKEN_EXPIRED`                                                             | Refresh via `POST /api/v1/refresh-token` or re-run SSO login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `TDEI_TOKEN_INVALID`                                                             | Call `tdei_sso_login` again; do not reuse the old Bearer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TDEI_FORBIDDEN`                                                                 | Check your TDEI account's project-group permissions; the error names the requirement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TDEI_NOT_FOUND`                                                                 | Verify the resource id and environment (dev/stage/prod).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TDEI_CONFLICT`                                                                  | Re-read the resource and retry with current values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `TDEI_UPSTREAM_5XX`                                                              | Retry; if it persists, check TDEI environment status.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TDEI_CONFIG_INVALID`                                                            | Check `.env` values and `tdei.config.json` against the schema.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TDEI_TOOL_DISABLED`                                                             | Enable the tool in `tdei.config.json`, then call `tdei_reload_config`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TDEI_CHILD_UNAVAILABLE`                                                         | Legacy error code: call `tdei_load_api_tools` to reload the in-process OpenAPI provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TDEI_CONFIG_INVALID`                                                            | Check the named variable against its rule; the error JSON includes a working example value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Connector diagnostics are written to stderr, which MCP clients usually capture in server logs. Keep stdout reserved for MCP messages.

## Checks for contributors

Run the deterministic lifecycle tests and TypeScript build without a live TDEI session:

```bash
pnpm test
pnpm test:installers
pnpm lint
pnpm build
```

The tests cover the loopback callback and token exchange, SSO-triggered tool loading, tool calls, logout, and signed-out availability. `pnpm lint` runs the TypeScript compiler, oxlint, and a Prettier check; fix formatting with `pnpm format` (or verify with `pnpm format:check`). The same three commands run in CI and as the pre-commit hook.

The hook also runs `pnpm knip`, `pnpm audit` and `pnpm secret-scan`. The secret
scan uses [gitleaks](https://github.com/gitleaks/gitleaks) when it is installed
(`brew install gitleaks`) and falls back to trufflehog; it scans exactly the
staged files, redacts any match, and fails the commit on a finding. CI still
runs a full-history trufflehog scan, so a missing local scanner only skips the
local gate.

`pnpm test:installers` exercises the two installers directly and runs first in the
pre-commit hook: it executes the served `curl ... | sh` wrapper against a
throwaway `HOME` for every supported client (install / update / uninstall /
combined core + workspace), checks the `npx` package spec, and drives the CLI
entry point the `npx` command launches. It stays offline. To also install the
CLI from GitHub the way a user does (needs network, git, and HEAD pushed):

```bash
TDEI_INSTALLER_E2E=1 pnpm test:installers
```

The `npx` spec pins the deployed commit with a 12-character abbreviated SHA on
purpose: npm 10 (the npm bundled with Node 22) fails on a full 40-character SHA
for a package with a `prepare` script — `GitFetcher requires an Arborist
constructor to pack a tarball` — because `npx` takes its hosted-tarball
shortcut for full SHAs and then cannot run the prepare step. Any shorter
committish takes the clone path instead (npm/cli#6723). That is the fallback;
once the CLI is on npm and `TDEI_NPX_PACKAGE=tdei-mcp@<version>` is set, the
pages use the standard registry spec and none of this applies.

To verify a real TDEI connection, configure the registered SSO client and callback in `.env`, then run:

```bash
pnpm test:live
```

This prints a browser login URL and waits up to five minutes for SSO. It then verifies authentication, loads and calls `listServices`, and logs out. Success prints `Live SSO session smoke test passed.`

For source development with SSO configuration loaded explicitly:

```bash
node --env-file=.env --import tsx src/index.ts
```

The source entry point uses the same stdio protocol and still needs an MCP client for initialization and tool calls.

## Workspace server extras

The `workspace` profile also serves three hand-written tools next to the spec-derived ones (`src/tdei-workspace/extras-client.ts`): `get_team_join_link` (the team campaign code, read from `get_team_for_workspace`), `list_workspace_changesets` and `get_changeset` (read-only; the OSM-compatible changeset API under `/workspace/{id}/api/0.6/`, which has no reviewed/flagged field), plus a `confirm: true` guard on `update_workspace` when `overrideConflicts` is set. Pre-checks that only validate or preview (`check_workspace_name`, `check_workspace_create`, `validate_tasks`, `generate_grid`) are advertised read-only. Every tool that moves a file returns a client-side curl command plus a structured `transfer` object (`src/tdei-shared/transfer-spec.ts`); the real bearer appears only in the curl command.

Dev, stage and prod parity is checked with `pnpm check:env-parity` (network required); known differences live in `docs/env-parity/allowed-differences.json`.

## Usage analytics and admin page

The gateway can count how it is used and show the numbers on an admin page. It is **off** until the `DB_*` settings point at a Postgres database: `DB_HOST`, `DB_PORT` (default `5432`), `DB_USER`, `DB_PASSWORD` and `DB_NAME`.

**What is collected:** per hour, environment (`dev`, `stage`, `prod`), profile (`core`, `workspace`), user email, client application (Claude Desktop, Claude Code, Codex, OpenCode, Cursor, VS Code, or `other`) and tool: the number of calls, the number of errors and the request and response sizes in bytes. Sign-ins are counted per day, environment and user. **What is never collected:** tool arguments, tool results, tokens, bearer headers, download or upload commands.

Client detection reads the MCP `clientInfo` name, then the optional `X-TDEI-MCP-Client` request header, then `User-Agent`. Calls from a client that is not recognised are counted as `other`.

Storage stays small because the gateway adds counts in memory and writes them every 10 seconds as hourly counters. Rows older than 90 days are rolled up into daily rows, and daily rows and sign-in counts are deleted after 730 days.

Local database (macOS with Homebrew; the first command is needed only once, it creates the data directory):

```bash
initdb -E UTF-8 --locale=en_US.UTF-8 /opt/homebrew/var/postgresql@17
```

```bash
brew services start postgresql@17
```

```bash
createdb tdei_mcp_analytics
```

```bash
export DB_HOST=localhost DB_PORT=5432 DB_USER="$(whoami)" DB_PASSWORD=unused DB_NAME=tdei_mcp_analytics
```

```bash
pnpm analytics:migrate
```

Migrations also run when the server starts. The database tests in `test/analytics-*.test.ts` run only when `TDEI_ANALYTICS_TEST_DATABASE_URL` is set (CI sets it to a Postgres service); each one works in its own throwaway schema.

The `DB_*` settings can live in `.env`, which `node --env-file=.env dist/index.js` loads. The server builds the connection string itself and encodes the user and password. Analytics stays off unless `DB_HOST`, `DB_USER`, `DB_PASSWORD` and `DB_NAME` are all set. With a local Postgres that trusts local connections, any `DB_PASSWORD` works.

**Admin page.** Open `/admin` on a standalone server, `/admin` on the gateway (proxied to the first connector's page — use `?env=all` as a `*` admin to see every environment), or `/<slug>/admin` on a gateway server (for example `/tdei-core-dev/admin`). It shows totals, calls per tool, the top 10 users for each tool and overall, calls per user per tool, clients, which client called which tool, and sign-ins. Pick the environment, profile and dates at the top; "all environments" combines them. Access comes from the `roles` table: the first admin is `pradeepcgudipati@gmail.com` for every environment (`*`). An admin for one environment (for example `dev`) sees only that environment; only an all-environments admin can read "all", and grant or revoke roles on the page. The last all-environments admin cannot be revoked. Sign-in uses the same TDEI browser sign-in as the MCP clients, and the page sets a signed cookie that lasts 8 hours. Use one database per environment when you deploy so prod data stays apart from dev; the schema is identical.

| Variable                        | Default     | Meaning                                                                                                                                                                                                                                                      |
| ------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TDEI_ANALYTICS_FLUSH_MS`       | `10000`     | How often counted calls are written.                                                                                                                                                                                                                         |
| `TDEI_ANALYTICS_DB_SSL`         | unset (off) | Encrypt the Postgres connection (`true`). Required for managed servers that enforce encryption (for example Azure Database for PostgreSQL, which rejects unencrypted clients with `no pg_hba.conf entry ... no encryption`); leave unset for local Postgres. |
| `TDEI_ANALYTICS_HOURLY_DAYS`    | `90`        | Hourly rows older than this are rolled up into daily rows.                                                                                                                                                                                                   |
| `TDEI_ANALYTICS_RETENTION_DAYS` | `730`       | Daily and sign-in rows older than this are deleted.                                                                                                                                                                                                          |

## Tool field lists

Each tool description ends with a `Fields - required: ... optional: ...` line. Raw OpenAPI tools get it from the spec at load time. For `tdei_*` tools, mandatory fields are generated from the spec by `scripts/generate-tool-fields.ts` using the bindings in `src/intents/tool-spec-map.ts`:

```bash
pnpm gen:tool-fields     # regenerate src/intents/generated/tool-fields.generated.ts
pnpm check:tool-fields   # fail if the committed file no longer matches the spec
```

Tool selection is guided by the routing guide in the server instructions (`src/intents/routing-guide.ts`); a test fails if a tool is added without a routing line.

## Multiple users and logins

- **A deployed or gateway server never shares a login.** Every tool call must carry the caller's own `Authorization: Bearer` token; without one the server answers `401` with an OAuth challenge. The server stores no user tokens and hands none to anyone else.
- **One user, several logins is fine.** Tokens live with each client, so the same person can be signed in from several machines or tools at once. Each login is validated and refreshed on its own, and a browser SSO cookie keeps repeat sign-ins quick.
- **Reuse of one login across MCP entries (dev, staging, workspace) applies only to a person on their own machine:** stdio, or a direct connection from the same machine's loopback with no proxy in between and not as a gateway child. There is no setting to enable it for remote callers.
- **Connection security.** Terminate TLS in front of the server and never expose its port directly. Requests that a proxy reports as plain HTTP (`X-Forwarded-Proto: http`) and that can carry credentials are refused with `TDEI_HTTPS_REQUIRED`. Responses are sent `no-store`, and HSTS is added on HTTPS.
- **Sign-in codes** are single-use, expire after two minutes, and are encrypted with a server secret as well as the PKCE challenge.

### Setting `TDEI_OAUTH_SECRET`

Generate it once and keep it. Changing it signs out anyone mid-login, and every replica must use the same value. Never put it in the image (it would be readable from `docker history` and the registry), the repo or CI logs.

- **Deployed through GitHub Actions:** store it as a GitHub secret named `TDEI_OAUTH_SECRET` in the `Development` environment. The deploy job copies it into the Container App as a secret and points the env var at it, so no Azure access is needed on your machine:

  ```bash
  openssl rand -hex 32 | gh secret set TDEI_OAUTH_SECRET --env Development
  ```

  The deploy fails with this command if the secret is missing or shorter than 32 characters.

- **Azure Container App by hand** (other environments):

  ```bash
  az containerapp secret set -n <app> -g <resource-group> --secrets tdei-oauth-secret=$(openssl rand -hex 32)
  az containerapp update -n <app> -g <resource-group> --set-env-vars TDEI_OAUTH_SECRET=secretref:tdei-oauth-secret
  ```

- **Local Docker (`pnpm deploy:docker`):** the script generates a secret into the git-ignored `.env` on first run and reuses it on every restart.
- **Any other host:** pass it as a runtime environment variable, for example `docker run -e TDEI_OAUTH_SECRET=... ` or your platform's secret store.
