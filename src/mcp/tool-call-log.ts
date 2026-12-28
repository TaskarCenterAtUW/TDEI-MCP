/**
 * One log line per tool call and per TDEI API call, for the gateway log API.
 * Active only when TDEI_LOG_API_KEY is set. Arguments, results and identities
 * are not logged: the caller appears as a short keyed hash of their email
 * (decode with scripts/log-user-tag.ts).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/server";

import { currentAnalyticsContext } from "../analytics/context.js";
import { log } from "./log.js";

type Handler = (...args: unknown[]) => unknown;
type Register = (name: string, config: unknown, handler: Handler) => unknown;

const currentTool = new AsyncLocalStorage<string>();

function logKey(): string | undefined {
  const key = process.env.TDEI_LOG_API_KEY?.trim();
  return key && /^[0-9a-f]{32}$/i.test(key) ? key : undefined;
}

/** 10 hex characters identifying a user; the same email and key always give the same tag. */
export function userTag(email: string, key: string): string {
  return createHmac("sha256", key).update(email.trim().toLowerCase()).digest("hex").slice(0, 10);
}

function caller(key: string): string {
  const ctx = currentAnalyticsContext();
  return `client=${ctx?.client ?? "-"} user=${ctx?.email ? userTag(ctx.email, key) : "-"}`;
}

/** Logs every call of every tool registered on the server after this. */
export function logToolCalls(server: McpServer): void {
  const register = server.registerTool.bind(server) as unknown as Register;
  const logged: Register = (name, config, handler) =>
    register(name, config, (...args) => {
      const key = logKey();
      if (!key) return handler(...args);
      return currentTool.run(name, async () => {
        const started = Date.now();
        let status = "error";
        try {
          const result = await handler(...args);
          if ((result as { isError?: unknown } | undefined)?.isError !== true) status = "ok";
          return result;
        } finally {
          log("info", `tool call name=${name} status=${status} ms=${Date.now() - started} ${caller(key)}`);
        }
      });
    });
  server.registerTool = logged as unknown as McpServer["registerTool"];
}

/** fetch for TDEI API requests that logs method, path, status and duration (no query string). */
export async function loggedFetch(fetchImpl: typeof fetch, url: string | URL, init: RequestInit): Promise<Response> {
  const key = logKey();
  if (!key) return fetchImpl(url, init);
  const started = Date.now();
  let status: number | string = "no-response";
  try {
    const response = await fetchImpl(url, init);
    status = response.status;
    return response;
  } finally {
    log(
      "info",
      `api call tool=${currentTool.getStore() ?? "-"} method=${init.method ?? "GET"} path=${new URL(url).pathname} status=${status} ms=${Date.now() - started} ${caller(key)}`,
    );
  }
}
