import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import {
  ensureCallbackRelay,
  RELAY_PORT,
  RELAY_TARGETS_NAME,
  relayDir,
  stopCallbackRelay,
  writeRelayFiles,
} from "../setup/relay.js";
import { CliError, EXIT } from "./errors.js";
import type { Target } from "./targets.js";
import { readTokens, writeTokens, type StoredTokens } from "./token-store.js";

export interface LoginIo {
  openUrl(url: string): void;
  stderr(text: string): void;
  startRelay(): Promise<boolean>;
  timeoutMs: number;
}

async function requestTokens(target: Target, form: Record<string, string>): Promise<StoredTokens> {
  let response: Response;
  try {
    response = await fetch(`${target.oauthBase}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new CliError(EXIT.server, `Cannot reach the sign-in server: ${(error as Error).message}`);
  }
  if (response.status === 400 || response.status === 401) {
    throw new CliError(EXIT.auth, `Sign-in was rejected (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new CliError(EXIT.server, `The sign-in server failed (HTTP ${response.status}).`);
  const body = (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!body.access_token) throw new CliError(EXIT.auth, "Sign-in returned no access token.");
  return {
    accessToken: body.access_token,
    ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    expiresAt: Date.now() + (body.expires_in ?? 1800) * 1000,
    gateway: target.gatewayOrigin,
  };
}

/** Waits on an ephemeral loopback port for the gateway to hand back the code. */
async function codeReceiver(state: string, timeoutMs: number) {
  let settle!: (result: string | Error) => void;
  const result = new Promise<string | Error>((resolve) => (settle = resolve));
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return void response.writeHead(404).end();
    const code = url.searchParams.get("code");
    const ok = code !== null && url.searchParams.get("state") === state;
    response.writeHead(ok ? 200 : 400, { "Content-Type": "text/plain", Connection: "close" });
    response.end(ok ? "Signed in. You can close this tab." : "Sign-in failed.");
    settle(ok ? code : new CliError(EXIT.auth, "Sign-in callback had a missing code or wrong state."));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    async code(): Promise<string> {
      const timer = setTimeout(() => settle(new CliError(EXIT.auth, "Timed out waiting for sign-in.")), timeoutMs);
      const value = await result;
      clearTimeout(timer);
      if (value instanceof Error) throw value;
      return value;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function login(target: Target, io: LoginIo): Promise<StoredTokens> {
  if (!(await io.startRelay())) {
    throw new CliError(
      EXIT.auth,
      `Cannot use port ${RELAY_PORT} for the sign-in relay. Stop whatever holds it (for example TDEI-Orchestrator) and retry.`,
    );
  }
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const receiver = await codeReceiver(state, io.timeoutMs);
  try {
    const url = new URL(`${target.oauthBase}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: "tdei-mcp",
      redirect_uri: receiver.redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    io.stderr(`Open this URL to sign in:\n${url.toString()}\n`);
    const pending = receiver.code();
    io.openUrl(url.toString());
    return await requestTokens(target, {
      grant_type: "authorization_code",
      code: await pending,
      code_verifier: verifier,
      redirect_uri: receiver.redirectUri,
    });
  } finally {
    receiver.close();
  }
}

/** TDEI_TOKEN, else the stored token for this gateway, refreshed when nearly expired. */
export async function accessToken(target: Target, home: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const fromEnv = env["TDEI_TOKEN"]?.trim();
  if (fromEnv) return fromEnv;
  const stored = readTokens(home, target.name);
  if (!stored || stored.gateway !== target.gatewayOrigin) return undefined;
  if (stored.expiresAt - Date.now() > 60_000) return stored.accessToken;
  if (!stored.refreshToken) return undefined;
  try {
    const fresh = await requestTokens(target, { grant_type: "refresh_token", refresh_token: stored.refreshToken });
    const merged = { refreshToken: stored.refreshToken, ...fresh };
    writeTokens(home, target.name, merged);
    return merged.accessToken;
  } catch (error) {
    // Only a rejected refresh token means "sign in again"; an outage is reported as one.
    if (error instanceof CliError && error.exitCode === EXIT.auth) return undefined;
    throw error;
  }
}

export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command as string, args as string[], { stdio: "ignore", detached: true });
  child.on("error", () => undefined); // the URL is also printed
  child.unref();
}

/**
 * The relay's target list is shared by every TDEI client on this machine, and
 * the first entry receives sign-in codes. Returns a function that puts the
 * files back after a CLI login, and stops a relay that login started.
 */
export function preserveRelayState(home: string): (stopRelay?: boolean) => void {
  const files = [RELAY_TARGETS_NAME, "sso-callback-relay.cjs"].map((name) => {
    const path = join(relayDir(home), name);
    return { path, content: existsSync(path) ? readFileSync(path, "utf-8") : undefined };
  });
  return (stopRelay = false) => {
    if (stopRelay) stopCallbackRelay(home);
    for (const { path, content } of files) {
      if (content === undefined) rmSync(path, { force: true });
      else writeFileSync(path, content, "utf-8");
    }
  };
}

export async function startSsoRelay(
  home: string,
  gatewayOrigin: string,
  onStarted: () => void = () => undefined,
): Promise<boolean> {
  // A relay that is already running re-reads the targets file on every callback.
  writeRelayFiles(home, gatewayOrigin, RELAY_PORT);
  const { listening, started } = await ensureCallbackRelay(home, gatewayOrigin);
  if (started) onStarted();
  if (!listening) return false;
  try {
    const health = await fetch(`http://127.0.0.1:${RELAY_PORT}/health`, { signal: AbortSignal.timeout(2000) });
    return ((await health.json()) as { service?: string }).service === "tdei-mcp-sso-relay";
  } catch {
    return false;
  }
}
