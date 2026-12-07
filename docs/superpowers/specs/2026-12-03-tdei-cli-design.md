# TDEI CLI (`tdei`): design

Date: 2026-12-03. Status: draft, awaiting approval.

## Intent

Let power users and automation scripts use TDEI tools, and later start durable
DBOS workflows, from a terminal without the chat UI. The motivation given is to
make the software agent-native through a standard CLI (inspired by
HKUDS/CLI-Anything).

## Goals

- Every tool a TDEI MCP server lists is callable from the CLI, with no CLI
  release needed when tools change.
- Output a script or agent can rely on: JSON on stdout, stable exit codes.
- Connect over Streamable HTTP only.

## Non-goals

- No stdio MCP and no local MCP server.
- No per-tool hand-written commands.
- No new DBOS engine or workflow logic in this repo.

## Anti-goals

- A script changes or deletes data without saying so explicitly.
- An AI-drafted plan runs without an explicit approval.
- A token appears in output or logs.

## Approaches

| Approach | Trade-off |
|---|---|
| **A. HTTP MCP client in TDEI-MCP (chosen)** | Commands follow the server. Needs a hosted server. |
| B. CLI in the orchestrator (Python) | Close to the run API; tool commands go through MCP anyway and live away from the tool definitions. |
| C. Generated with CLI-Anything | Possibly quicker start; generated code to maintain beside the tool definitions. Its docs have not been reviewed. |

## Delivery in two phases

Phase 1 (tool commands) is what this design specifies and what the first plan
builds. Phase 2 (workflow commands) depends on orchestrator changes and gets its
own design.

## Phase 1

### Commands

```
tdei auth login|status|logout  --env <env> [--server core|workspace]
tdei tools list                --env <env> [--server ...]
tdei tools describe <tool>     --env <env> [--server ...]
tdei call <tool>               --env <env> [--server ...] [--args '<json>' | --args-file <path>] [--yes]
```

- `--env` is `dev`, `staging` or `production`. There is no default for it, in
  line with the server rule against picking an environment for the user.
- `--server` defaults to `core`.
- The gateway base URL comes from `--url` or `TDEI_MCP_URL`. The server URL is
  `<base>/tdei-<server>-<env>/mcp`. Workspace names differ (`stage`, `prod`) in
  `mcps.json`, so the CLI maps them.
- `tools describe` prints the server's input schema and description unchanged.

### Output and exit codes

stdout carries only the JSON result; messages go to stderr.

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | The tool returned an error |
| 2 | Bad usage or invalid arguments |
| 3 | Sign-in required |
| 4 | Confirmation required (`--yes` missing) |
| 5 | Server unreachable or protocol failure |
| 6 | File transfer failed |

`tdei call` never opens a browser or prompts. It exits 3 or 4 instead.

### Sign-in

- The gateway already offers OAuth authorization code with PKCE, accepts a
  loopback `redirect_uri`, and has a refresh-token grant
  (`src/oauth/mcp-oauth.ts`).
- The SSO redirect registered in Keycloak is `http://127.0.0.1:8765/callback`.
  Against a hosted gateway, `auth login` must therefore relay that port to
  `<gateway>/auth/callback` while sign-in is in progress, as the client
  installers do today.
- Tokens are stored per environment and server in `~/.tdei/cli/`, mode `0600`,
  and refreshed automatically.
- `TDEI_TOKEN`, when set, is used instead of stored tokens (for CI).
- `logout` deletes the stored tokens. It does not revoke them at the provider.

### Confirmation for writes

Only one tool sets an MCP `readOnlyHint` today
(`src/tdei-workspace/export-tool.ts`). Phase 1 adds it to the other read tools
on the server. The CLI requires
`--yes` for every tool not marked read-only, so an unmarked tool fails safe.

### File uploads and downloads

Tools return a `curlCommand` for the client to run. The CLI does not pass it to
a shell. It parses it into arguments and runs `curl` only if:

- the URL is HTTPS on the TDEI API host of the selected environment and server,
  taken from a table built into the CLI that matches `mcps.json` (tests may
  override it to a loopback fake);
- every flag is one the server's builders emit today;
- local file paths match paths the user supplied in the arguments.

`$TDEI_TOKEN` is substituted by the CLI. The command and token are removed from
the printed result and replaced with the file path and HTTP status. The token
reaches `curl` through a private temporary header file, not an argument.

Asynchronous tools return a `job_id`; the script polls with
`tdei call tdei_list_jobs`. A `--wait` flag is out of scope for Phase 1.

### Where it lives

`src/cli/` in this repo, published as a second binary `tdei` in the `tdei-mcp`
package, using `@modelcontextprotocol/client`.

### Testing

Test-first, against this repo's HTTP server on loopback with a fake TDEI
backend: each exit code, `--yes` enforcement, token file permissions and
refresh, no token in output, and rejection of curl commands with a wrong host,
unknown flag or unexpected path. `pnpm precommit` must pass. README gains a CLI
section.

## Phase 2: workflow commands (outline only)

Intended commands: `tdei run plan "<request>"`, `approve <plan_id>`,
`status <run_id>`, `watch <run_id>`, and answering mid-run input requests.
`plan` and `approve` stay separate.

Blockers found on the orchestrator's `beta` branch:

1. API auth is a browser session cookie only; scripts need another way in.
   State-changing calls also need the `x-requested-with: tdei-orchestrator`
   header.
2. `TDEI_EXECUTION_ENGINE` defaults to `inprocess`; DBOS is gated on a
   proof-of-concept.
3. Plans come from a chat message; there is no endpoint that runs a saved
   workflow directly.

## Not verified

- That the deployed gateway never shares one login between callers. The current
  code refuses to for non-local callers (`src/http.ts`,
  `getValidSessionTokens`), but the orchestrator spec records that it once did
  and the deployed version was not checked. Test with two accounts before
  releasing to power users.
- Refresh-token lifetime, which limits how long unattended scripts keep working.
- Whether one sign-in's token is accepted by both core and workspace servers.
- Context Harbor planning context was unavailable ("Connection closed").

## Left to the builder

Argument parsing approach (prefer `node:util` `parseArgs`, no new dependency),
internal module layout, and error message wording.
