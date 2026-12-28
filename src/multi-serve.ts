#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { superviseChildren } from "./child-supervisor.js";
import {
  captureConsole,
  createLogApiServer,
  createLogStore,
  createNginxLogReceiver,
  LOG_API_PORT,
  logApiKey,
  NGINX_SYSLOG_PORT,
} from "./log-api.js";
import {
  loadMultiMcpFile,
  resolveMultiMcp,
  resolveMultiMcpFilePath,
  type ResolvedMultiMcpServer,
} from "./multi-config.js";

function flagValue(name: string): string | undefined {
  const inline = process.argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  if (inline !== undefined) return inline.trim();
  const index = process.argv.indexOf(name);
  if (index !== -1 && index + 1 < process.argv.length) return process.argv[index + 1]?.trim();
  return undefined;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function indexEntry(): string {
  // dist/multi-serve.js -> dist/index.js (same for src/ under tsx).
  return resolve(dirname(fileURLToPath(import.meta.url)), "index.js");
}

// V8 old-space cap per child (MB). Six children + parent + nginx share one
// container (1Gi in Azure), so an uncapped child could OOM-kill the whole
// gateway. Override with TDEI_CHILD_MAX_OLD_SPACE_MB; 0 disables the cap.
const DEFAULT_CHILD_MAX_OLD_SPACE_MB = 96;

function childNodeArgs(): string[] {
  const raw = process.env.TDEI_CHILD_MAX_OLD_SPACE_MB;
  const mb = raw === undefined || raw.trim() === "" ? DEFAULT_CHILD_MAX_OLD_SPACE_MB : Number(raw);
  if (!Number.isInteger(mb) || mb < 0) {
    throw new Error(`TDEI_CHILD_MAX_OLD_SPACE_MB must be a non-negative integer, got "${raw}"`);
  }
  return mb === 0 ? [] : [`--max-old-space-size=${mb}`];
}

/** Starts the key-protected log API when TDEI_LOG_API_KEY is set. Never fatal. */
function startLogApi(host: string): () => void {
  const key = logApiKey();
  if (!key) return () => {};
  const store = createLogStore();
  const stopCapture = captureConsole(store);
  const server = createLogApiServer(store, key);
  server.on("error", (error) => console.error(`[log-api] not serving: ${error.message}`));
  server.listen(LOG_API_PORT, host);
  const nginxLogs = createNginxLogReceiver(store);
  nginxLogs.on("error", (error) => console.error(`[log-api] nginx logs not captured: ${error.message}`));
  nginxLogs.bind(NGINX_SYSLOG_PORT, "127.0.0.1");
  return () => {
    server.close();
    nginxLogs.close();
    stopCapture();
  };
}

function startChild(server: ResolvedMultiMcpServer, extraEnv: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(
    process.execPath,
    [...childNodeArgs(), indexEntry(), "--transport=http", "--port", String(server.port), "--host", server.host],
    {
      env: {
        ...process.env,
        ...extraEnv,
        TDEI_API_URL: server.apiUrl,
        TDEI_AUTH_API_URL: server.authApiUrl,
        TDEI_SPEC_URL: server.specUrl,
        // Empty means "derive from the core host"; never inherit another server's value from the parent.
        TDEI_USER_API_URL: server.userApiUrl ?? "",
        TDEI_USER_SPEC_URL: server.userSpecUrl ?? "",
        TDEI_HTTP_HOST: server.host,
        TDEI_HTTP_PORT: String(server.port),
        TDEI_HTTP_BASE_PATH: server.basePath,
        TDEI_SSO_CALLBACK_URL: server.ssoCallbackUrl,
        TDEI_GATEWAY_SLUG: server.slug,
        TDEI_MCP_NAME: server.name,
        TDEI_MCP_PROFILE: server.profile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (line.trim()) console.log(`[${server.name}] ${line}`);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (line.trim()) console.error(`[${server.name}] ${line}`);
    }
  });
  return child;
}

export async function serveMulti(): Promise<{ servers: ResolvedMultiMcpServer[]; close(): Promise<void> }> {
  const filePath = resolveMultiMcpFilePath(flagValue("--file"));
  const file = loadMultiMcpFile(filePath);
  const hostOverride = flagValue("--host");
  const basePortRaw = flagValue("--base-port") ?? flagValue("--port");
  const servers = resolveMultiMcp(file, {
    ...(hostOverride ? { host: hostOverride } : {}),
    ...(basePortRaw !== undefined ? { basePort: Number(basePortRaw) } : {}),
  });

  // Started before the children so their first lines are captured.
  const stopLogApi = startLogApi(servers[0]?.host ?? "127.0.0.1");

  // Shared TDEI_* env (CORS, geocoder, TLS) is inherited; per-server
  // API/spec/port/path/callback are pinned per child above so the
  // singleton getConfig() in each child stays isolated.
  const children = new Map<string, ChildProcess>();
  for (const server of servers) {
    children.set(server.name, startChild(server, {}));
  }

  console.error(`[multi-mcp] launched ${servers.length} servers from ${filePath}`);
  for (const server of servers) {
    console.error(`[multi-mcp] ${server.name} -> ${server.url} (api ${server.apiUrl})`);
  }

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    stopLogApi();
    await Promise.all(
      [...children.values()].map(
        (child) =>
          new Promise<void>((resolvePromise) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolvePromise();
              return;
            }
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              resolvePromise();
            }, 5000);
            child.once("exit", () => {
              clearTimeout(timer);
              resolvePromise();
            });
            child.kill("SIGTERM");
          }),
      ),
    );
  };

  const onSignal = (): void => {
    void close().then(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const byName = new Map(servers.map((server) => [server.name, server]));
  superviseChildren(children, {
    restart: (name) => startChild(byName.get(name)!, {}),
    isClosing: () => closing,
    onGiveUp: (_name, code) => void close().then(() => process.exit(code || 1)),
  });

  return { servers, close };
}

if (isEntryPoint()) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      [
        "Usage: tdei-mcp-multi [--file mcps.json] [--host 127.0.0.1] [--base-port 3000]",
        "",
        "mcps.json:",
        '  {"host":"127.0.0.1","basePort":3000,"servers":[{"name":"tdei-core","apiUrl":"https://api-dev.tdei.us"}]}',
        "Ports auto-increment from basePort; specUrl defaults via specUrlForApiUrl; basePath defaults to /<slug>/mcp.",
        "All servers share one SSO callback (ssoCallbackPort, default 8765); Keycloak registers one redirect URI.",
      ].join("\n"),
    );
    process.exit(0);
  }
  try {
    await serveMulti();
  } catch (error) {
    console.error(`[multi-mcp] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
