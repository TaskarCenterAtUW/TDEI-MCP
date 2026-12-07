#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { Client } from "@modelcontextprotocol/client";

import { accessToken, login, openInBrowser, preserveRelayState, startSsoRelay } from "./auth.js";
import { parseCurlCommand, TransferRefused } from "./curl-command.js";
import { CliError, EXIT } from "./errors.js";
import { connect, parseToolResult } from "./mcp.js";
import { resolveTarget, type CliEnv, type CliServer, type Target } from "./targets.js";
import { deleteTokens, readTokens, writeTokens } from "./token-store.js";
import { runTransfer, type SpawnLike } from "./transfer.js";

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  cwd: string;
  stdout(text: string): void;
  stderr(text: string): void;
  resolveTarget: typeof resolveTarget;
  spawn?: SpawnLike;
}

type RunDeps = CliDeps & { secrets: Set<string> };

const USAGE = `Usage:
  tdei auth login|status|logout --env <env> [--server ...] [--url ...]
  tdei tools list              --env <env> [--server core|workspace] [--url <gateway>]
  tdei tools describe <tool>   --env <env> [--server ...] [--url ...]
  tdei call <tool>             --env <env> [--server ...] [--url ...]
                               [--args '<json>' | --args-file <path>] [--yes]
<env> is dev, staging or production. The gateway URL may come from TDEI_MCP_URL.`;

const OPTIONS = {
  env: { type: "string" },
  server: { type: "string", default: "core" },
  url: { type: "string" },
  args: { type: "string" },
  "args-file": { type: "string" },
  yes: { type: "boolean", default: false },
} as const;

type Values = ReturnType<typeof parse>["values"];

function usage(message: string): CliError {
  return new CliError(EXIT.usage, `${message}\n${USAGE}`);
}

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: true });
  } catch (error) {
    throw usage(error instanceof Error ? error.message : String(error));
  }
}

function targetFrom(values: Values, deps: CliDeps): Target {
  const env = values.env;
  if (env !== "dev" && env !== "staging" && env !== "production") {
    throw usage("--env must be dev, staging or production.");
  }
  const server = values.server;
  if (server !== "core" && server !== "workspace") throw usage("--server must be core or workspace.");
  const base = values.url ?? deps.env["TDEI_MCP_URL"];
  if (!base || !URL.canParse(base)) throw usage("Give the gateway URL with --url or TDEI_MCP_URL.");
  const { protocol, hostname } = new URL(base);
  const loopback = protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !loopback) throw usage("The gateway URL must use https (http only on loopback).");
  return deps.resolveTarget(env satisfies CliEnv, server satisfies CliServer, base);
}

function print(deps: CliDeps, value: unknown): void {
  deps.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

async function withClient<T>(target: Target, token: string | undefined, run: (client: Client) => Promise<T>) {
  const client = await connect(target, token);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function summary(tool: { name: string; description?: string | undefined; annotations?: unknown }) {
  const annotations = tool.annotations as { readOnlyHint?: boolean } | undefined;
  return { name: tool.name, description: tool.description ?? "", readOnly: annotations?.readOnlyHint === true };
}

async function tools(positionals: string[], target: Target, deps: CliDeps): Promise<number> {
  const [action, name, ...rest] = positionals;
  const valid = (action === "list" && !name) || (action === "describe" && name !== undefined && rest.length === 0);
  if (!valid) throw usage("Expected `tools list` or `tools describe <tool>`.");
  return withClient(target, undefined, async (client) => {
    const listed = (await client.listTools()).tools;
    if (action === "list") {
      print(deps, listed.map(summary));
      return EXIT.ok;
    }
    const tool = listed.find((candidate) => candidate.name === name);
    if (!tool) throw new CliError(EXIT.usage, `Unknown tool "${name}". Run \`tdei tools list\`.`);
    print(deps, { ...summary(tool), inputSchema: tool.inputSchema });
    return EXIT.ok;
  });
}

function toolArguments(values: Values, cwd: string): Record<string, unknown> {
  const file = values["args-file"];
  if (values.args !== undefined && file !== undefined) throw usage("Use --args or --args-file, not both.");
  let parsed: unknown;
  try {
    const text = file !== undefined ? readFileSync(resolve(cwd, file), "utf-8") : (values.args ?? "{}");
    parsed = JSON.parse(text);
  } catch (error) {
    throw usage(`Cannot read tool arguments: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw usage("Tool arguments must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function signInRequired(values: Values): CliError {
  return new CliError(
    EXIT.auth,
    `Sign-in required. Run \`tdei auth login --env ${values.env} --server ${values.server}\` or set TDEI_TOKEN.`,
  );
}

function isUnauthorized(error: unknown): boolean {
  const candidate = error as { name?: string; status?: number; data?: { status?: number }; message?: string };
  return (
    candidate?.name === "UnauthorizedError" ||
    candidate?.status === 401 ||
    candidate?.data?.status === 401 ||
    /\b401\b|TDEI_SSO_REQUIRED/.test(candidate?.message ?? "")
  );
}

function findCommand(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const direct = (value as { curlCommand?: unknown }).curlCommand;
  if (typeof direct === "string") return direct;
  return Object.values(value).map(findCommand).find(Boolean);
}

/** Drops the server's command text, which carries the token and is meant for an agent. */
function withoutCommand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCommand);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "curlCommand" && key !== "instruction")
      .map(([key, entry]) => [key, withoutCommand(entry)]),
  );
}

async function transfer(
  command: string,
  value: unknown,
  context: { target: Target; args: unknown; token: string; deps: CliDeps },
): Promise<number> {
  const { target, args, token, deps } = context;
  let plan;
  try {
    plan = parseCurlCommand(command, { apiOrigin: target.apiOrigin, args, home: deps.home, cwd: deps.cwd });
  } catch (error) {
    if (error instanceof TransferRefused) {
      throw new CliError(EXIT.transfer, `Refused the server's transfer command: ${error.message}`);
    }
    throw error;
  }
  const { ok, ...outcome } = await runTransfer(plan, token, deps.spawn).catch((error: unknown) => {
    throw new CliError(EXIT.transfer, `Could not run curl: ${error instanceof Error ? error.message : String(error)}`);
  });
  print(deps, { ...(withoutCommand(value) as object), transfer: outcome });
  return ok ? EXIT.ok : EXIT.transfer;
}

async function call(positionals: string[], values: Values, deps: RunDeps): Promise<number> {
  const [name, ...rest] = positionals;
  if (!name || rest.length > 0) throw usage("Expected `tdei call <tool>`.");
  const target = targetFrom(values, deps);
  const args = toolArguments(values, deps.cwd);
  let token: string | undefined;
  try {
    token = await accessToken(target, deps.home, deps.env);
    if (token) deps.secrets.add(token);
    return await withClient(target, token, async (client) => {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === name);
      if (!tool) throw new CliError(EXIT.usage, `Unknown tool "${name}". Run \`tdei tools list\`.`);
      if (!summary(tool).readOnly && !values.yes) {
        throw new CliError(EXIT.confirm, `"${name}" can change data. Add --yes to run it.`);
      }
      const { value, exitCode } = parseToolResult(await client.callTool({ name, arguments: args }));
      if (exitCode === EXIT.tool && JSON.stringify(value).includes("TDEI_SSO_REQUIRED")) throw signInRequired(values);
      const command = exitCode === EXIT.ok ? findCommand(value) : undefined;
      if (command) {
        if (!token) throw signInRequired(values);
        return await transfer(command, value, { target, args, token, deps });
      }
      print(deps, value);
      return exitCode;
    });
  } catch (error) {
    if (isUnauthorized(error)) throw signInRequired(values);
    throw error;
  }
}

/** Removes every token the CLI has used from everything it prints. */
function redacted(deps: CliDeps): RunDeps {
  const secrets = new Set<string>();
  const env = deps.env["TDEI_TOKEN"]?.trim();
  if (env) secrets.add(env);
  const clean = (text: string) => [...secrets].reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
  return {
    ...deps,
    secrets,
    stdout: (text) => deps.stdout(clean(text)),
    stderr: (text) => deps.stderr(clean(text)),
  };
}

async function auth(positionals: string[], target: Target, deps: CliDeps): Promise<number> {
  const [action, ...rest] = positionals;
  if (rest.length > 0 || !["login", "status", "logout"].includes(action ?? "")) {
    throw usage("Expected `tdei auth login|status|logout`.");
  }
  if (action === "login") {
    const restoreRelay = preserveRelayState(deps.home);
    let startedRelay = false;
    try {
      const tokens = await login(target, {
        openUrl: openInBrowser,
        stderr: deps.stderr,
        startRelay: () => startSsoRelay(deps.home, target.gatewayOrigin, () => (startedRelay = true)),
        timeoutMs: 5 * 60_000,
      });
      writeTokens(deps.home, target.name, tokens);
    } finally {
      restoreRelay(startedRelay);
    }
  }
  if (action === "logout") deleteTokens(deps.home, target.name);
  const stored = readTokens(deps.home, target.name);
  const usable =
    stored?.gateway === target.gatewayOrigin && (stored.expiresAt > Date.now() || stored.refreshToken !== undefined);
  print(deps, {
    server: target.name,
    signedIn: usable,
    ...(usable && stored ? { expiresAt: new Date(stored.expiresAt).toISOString() } : {}),
  });
  return EXIT.ok;
}

export async function runCli(argv: string[], io: CliDeps): Promise<number> {
  const deps = redacted(io);
  try {
    const { values, positionals } = parse(argv);
    const [command, ...rest] = positionals;
    if (command === "auth") return await auth(rest, targetFrom(values, deps), deps);
    if (command === "tools") return await tools(rest, targetFrom(values, deps), deps);
    if (command === "call") return await call(rest, values, deps);
    throw usage(command ? `Unknown command "${command}".` : "No command given.");
  } catch (error) {
    if (error instanceof CliError) {
      deps.stderr(`${error.message}\n`);
      return error.exitCode;
    }
    deps.stderr(`Server request failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.server;
  }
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

if (isEntryPoint()) {
  process.exitCode = await runCli(process.argv.slice(2), {
    env: process.env,
    home: homedir(),
    cwd: process.cwd(),
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    resolveTarget,
  });
}
