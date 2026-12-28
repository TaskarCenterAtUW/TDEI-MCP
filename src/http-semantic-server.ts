import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { HttpTdeiOperations } from "./adapters/http-tdei-operations.js";
import { BUILD } from "./build-info.js";
import type { AuthManager } from "./auth/auth-manager.js";
import { ensureSessionAuth } from "./auth/require-auth.js";
import { getConfig } from "./config.js";
import { tdeiServerInstructions, type TdeiServerProfile } from "./intents/server-instructions.js";
import { registerSemanticTools } from "./intents/register-tools.js";
import { SemanticIntentModule } from "./intents/semantic-intent-module.js";
import type { PlaceResolver } from "./intents/place-resolver.js";
import { logToolCalls } from "./mcp/tool-call-log.js";
import { errorResult } from "./mcp/responses.js";
import { signInText } from "./mcp/errors.js";
import type { OpenApiClientLike } from "./tdei-user/composite-client.js";
import { OpenApiToolsLifecycle } from "./openapi/openapi-tools-lifecycle.js";
import { REGISTERED_SSO_REDIRECT_URI } from "./sso-public-callback.js";
import { registerTdeiOpenApiTools } from "./tdei-core/register-openapi-tools.js";
import { registerTdeiWorkspaceOpenApiTools } from "./tdei-workspace/register-openapi-tools.js";

export interface HttpSemanticServerOptions {
  accessToken?: string;
  authManager?: AuthManager;
  openApiMcpClient?: OpenApiClientLike;
  preloadOpenApiTools?: boolean;
  apiUrl: string;
  /** User Management API origin for tdei_my_project_group_roles (core profile). */
  userApiUrl?: string | undefined;
  fetchImpl?: typeof fetch;
  places?: PlaceResolver;
  publicBaseUrl?: string;
  /** Server profile used to select core or workspace instructions (default core). */
  profile?: TdeiServerProfile;
  /** Explicit instructions override; takes precedence over profile. */
  instructions?: string;
  /**
   * Gateway child slug. When set, SSO redirects the browser to the
   * Keycloak-registered loopback callback and does not bind a listener
   * inside the container. A local relay forwards that hit to /auth/callback.
   */
  gatewaySlug?: string | undefined;
  /**
   * Bind the loopback SSO callback listener on login/logout (default true).
   * The Streamable HTTP server already serves /auth/callback on its own
   * port, so it passes false and SSO never holds a second port.
   */
  ssoCallbackListener?: boolean | undefined;
}

function normalizeCallbackUrlForComplete(input: string, configuredCallbackUrl: string): string {
  const trimmed = input.trim();
  const configured = new URL(configuredCallbackUrl);
  if (trimmed.startsWith("?") || trimmed.startsWith("code=") || trimmed.startsWith("state=")) {
    const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    configured.search = query;
    return configured.toString();
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.pathname === "/auth/callback" ||
        parsed.pathname === "/callback" ||
        parsed.pathname.endsWith("/auth/callback")) &&
      (parsed.searchParams.has("code") || parsed.searchParams.has("error"))
    ) {
      configured.search = parsed.search;
      return configured.toString();
    }
  } catch {
    // Fall through and let AuthManager.completeSsoLogin validate as-is.
  }
  return trimmed;
}

export function createHttpSemanticServer(options: HttpSemanticServerOptions): McpServer {
  const server = new McpServer(
    {
      name: "tdei-mcp",
      version: BUILD.serverVersion,
    },
    {
      instructions: options.instructions ?? tdeiServerInstructions(options.profile ?? "core"),
    },
  );
  logToolCalls(server);
  const auth = options.authManager;
  const module = new SemanticIntentModule({
    operations: new HttpTdeiOperations(
      options.apiUrl,
      options.fetchImpl,
      15_000,
      auth
        ? {
            tokenProvider: () => auth.getAccessToken(),
          }
        : undefined,
    ),
    places: options.places ?? {
      async forwardGeocode() {
        return [];
      },
    },
    apiUrl: options.apiUrl,
    ...(options.userApiUrl ? { userApiUrl: options.userApiUrl } : {}),
    ...(auth ? { tokenProvider: () => auth.getAccessToken() } : {}),
    ...(auth ? { identityProvider: () => auth.getIdentity() } : {}),
  });
  const accessToken = options.accessToken;
  const profile = options.profile ?? "core";
  // The semantic tdei_* tools talk to the TDEI core API; a workspace server has
  // its own backend and exposes only its OpenAPI tools.
  // Without a session auth manager (per-request bearer mode) there is no
  // session to gate on: the bearer is validated per request instead.
  if (profile === "core" && !auth) {
    registerSemanticTools(server, module, accessToken !== undefined ? () => ({ accessToken }) : undefined);
  }

  if (auth) {
    const gatewaySlug = options.gatewaySlug?.trim() || undefined;
    const bindCallbackListener = gatewaySlug ? false : (options.ssoCallbackListener ?? true);
    const browserRedirectUri = gatewaySlug ? REGISTERED_SSO_REDIRECT_URI : undefined;
    const ssoBrowserOptions = {
      bindCallbackListener,
      ...(browserRedirectUri ? { redirectUri: browserRedirectUri } : {}),
    };
    // Pre-call auth gate: no tool runs without a usable session token. When
    // the session is signed out it starts (or reuses) the browser login and
    // reports its copy-pasteable loginUrl instead of failing mid-call.
    const authGate = (): Promise<void> =>
      ensureSessionAuth(auth, {
        ...ssoBrowserOptions,
        preflight: true,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    if (profile === "core") {
      registerSemanticTools(server, module, accessToken !== undefined ? () => ({ accessToken }) : undefined, authGate);
    }
    const openApiLifecycle = options.openApiMcpClient
      ? new OpenApiToolsLifecycle(
          server,
          auth,
          options.openApiMcpClient,
          profile === "workspace" ? registerTdeiWorkspaceOpenApiTools : registerTdeiOpenApiTools,
          undefined,
          authGate,
        )
      : undefined;

    const ssoLoginHandler = async (): Promise<CallToolResult> => {
      try {
        if (auth.getStatus().authenticated) {
          if (openApiLifecycle && !openApiLifecycle.isLoaded()) {
            await openApiLifecycle.load().catch(() => undefined);
          }
          return {
            content: [
              {
                type: "text",
                text: "TDEI SSO session is already authenticated.",
              },
            ],
          };
        }

        // Validity-first shared login: another MCP on the same auth server may
        // already hold a live session. Reuse it instead of opening a browser.
        const restoredShared = await auth.restoreSharedSession(options.fetchImpl).catch(() => false);
        if (restoredShared && auth.getStatus().authenticated) {
          if (openApiLifecycle && !openApiLifecycle.isLoaded()) {
            await openApiLifecycle.load().catch(() => undefined);
          }
          return {
            content: [
              {
                type: "text",
                text: "TDEI SSO session is already authenticated (reused shared login).",
              },
            ],
          };
        }

        const login = await auth.startSsoLogin({
          ...ssoBrowserOptions,
          preflight: true,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
        void login.completion
          .then(async () => {
            if (openApiLifecycle) {
              await openApiLifecycle.load().catch(() => undefined);
            }
          })
          .catch(() => undefined);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "login_pending",
                  loginUrl: login.loginUrl,
                  callbackUrl: browserRedirectUri ?? login.callbackUrl,
                  message:
                    "Sign-in needs the local callback relay on the CLIENT machine (setup registers it as a service: on macOS it starts only when a sign-in needs it, elsewhere at login; `tdei-mcp doctor --fix` (same npx package as setup) diagnoses and repairs it). If it is not running, start it in the background: `node ~/.tdei-mcp/sso-callback-relay.cjs` (sh: append `&`; PowerShell: `Start-Process -NoNewWindow node $HOME/.tdei-mcp/sso-callback-relay.cjs`). If that file is missing, re-run your TDEI install command. Then open loginUrl in your browser and approve the sign-in. When the page says login complete, return here. If the browser cannot reach the callback, paste its address-bar URL into tdei_sso_complete instead. If port 8765 is held by another local backend (for example TDEI-Orchestrator), stop that backend first: only one process can hold the shared Keycloak redirect port at a time.",
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    };
    server.registerTool(
      "tdei_sso_login",
      {
        description:
          "Start TDEI browser SSO login to fetch and store the TDEI access token for this MCP server session. Open the returned loginUrl in your browser to sign in.",
        inputSchema: z.object({}),
      },
      ssoLoginHandler,
    );
    server.registerTool(
      "tdei_login",
      {
        description:
          "Alias of tdei_sso_login: start TDEI browser SSO login to fetch and store the TDEI access token for this MCP server session. Open the returned loginUrl in your browser to sign in.",
        inputSchema: z.object({}),
      },
      ssoLoginHandler,
    );
    server.registerTool(
      "tdei_authenticate",
      {
        description:
          "Alias of tdei_sso_login: start TDEI browser SSO login to fetch and store the TDEI access token for this MCP server session. Open the returned loginUrl in your browser to sign in.",
        inputSchema: z.object({}),
      },
      ssoLoginHandler,
    );

    server.registerTool(
      "tdei_sso_complete",
      {
        description:
          "Complete a pending TDEI SSO login using the final callback URL (or ?code=...&state=... query string) from the browser address bar.",
        inputSchema: z.object({
          callbackUrl: z
            .string()
            .min(1)
            .describe(
              "The final callback URL (e.g. http://127.0.0.1:8765/callback?code=...&state=...) from the browser address bar.",
            ),
        }),
      },
      async ({ callbackUrl }) => {
        try {
          const normalized = normalizeCallbackUrlForComplete(callbackUrl, getConfig().ssoCallbackUrl);
          await auth.completeSsoLogin(normalized);
          if (openApiLifecycle) {
            await openApiLifecycle.load().catch(() => undefined);
          }
          return {
            content: [{ type: "text", text: "TDEI SSO login completed." }],
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    );

    server.registerTool(
      "tdei_auth_status",
      {
        description:
          "Check whether TDEI SSO is configured and whether the current session is signed out, pending, or authenticated.",
        inputSchema: z.object({}),
      },
      async () => {
        const status = auth.getStatus();
        const identity = auth.getIdentity();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(identity ? { ...status, identity } : status, null, 2),
            },
          ],
        };
      },
    );

    server.registerTool(
      "tdei_test_authentication",
      {
        description: "Check whether the connector currently has a usable TDEI SSO access token.",
        inputSchema: z.object({}),
      },
      async () => {
        try {
          await auth.getAccessToken();
          return {
            content: [{ type: "text", text: "TDEI authentication is valid." }],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message === "TDEI_SSO_REQUIRED") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `TDEI SSO login is required. ${signInText()}`,
                },
              ],
            };
          }
          return {
            isError: true,
            content: [{ type: "text", text: message }],
          };
        }
      },
    );

    server.registerTool(
      "tdei_sso_logout",
      {
        description:
          "Log out of the current TDEI SSO session (GET /api/v1/sso-logout). Clears local tokens and returns the browser logout URL.",
        inputSchema: z.object({}),
      },
      async () => {
        try {
          const logout = openApiLifecycle
            ? await openApiLifecycle.logout(ssoBrowserOptions)
            : await auth.logout(ssoBrowserOptions);
          void logout.completion.catch(() => undefined);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "logout_pending",
                    logoutUrl: logout.logoutUrl,
                    callbackUrl: logout.callbackUrl,
                    message:
                      "Open logoutUrl in your browser to complete TDEI SSO logout (GET /api/v1/sso-logout). Local tokens have been cleared.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    );
    server.registerTool(
      "tdei_logout",
      {
        description: "Alias of tdei_sso_logout: log out of the current TDEI SSO session (GET /api/v1/sso-logout).",
        inputSchema: z.object({}),
      },
      async () => {
        try {
          const logout = openApiLifecycle
            ? await openApiLifecycle.logout(ssoBrowserOptions)
            : await auth.logout(ssoBrowserOptions);
          void logout.completion.catch(() => undefined);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "logout_pending",
                    logoutUrl: logout.logoutUrl,
                    callbackUrl: logout.callbackUrl,
                    message:
                      "Open logoutUrl in your browser to complete TDEI SSO logout (GET /api/v1/sso-logout). Local tokens have been cleared.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    );

    if (openApiLifecycle) {
      server.registerTool(
        "tdei_load_api_tools",
        {
          description: "Load all OpenAPI-generated TDEI API tools into this MCP server.",
          inputSchema: z.object({}),
        },
        async () => {
          try {
            const loadResult = await openApiLifecycle.load();
            return {
              content: [
                {
                  type: "text",
                  text:
                    loadResult === "already-loaded"
                      ? "TDEI API tools are already loaded."
                      : "TDEI API tools loaded successfully.",
                },
              ],
            };
          } catch (error) {
            return errorResult(error);
          }
        },
      );
      if (options.preloadOpenApiTools || options.openApiMcpClient?.isConnected()) {
        (server as McpServer & { __openApiInit?: Promise<unknown> }).__openApiInit = openApiLifecycle
          .load()
          .catch(() => undefined);
      }
    }
  }

  return server;
}

export async function createReadyHttpSemanticServer(options: HttpSemanticServerOptions): Promise<McpServer> {
  const server = createHttpSemanticServer(options) as McpServer & {
    __openApiInit?: Promise<unknown>;
  };
  if (server.__openApiInit) {
    await server.__openApiInit;
  }
  return server;
}
