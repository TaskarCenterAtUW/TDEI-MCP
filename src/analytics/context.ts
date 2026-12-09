import { AsyncLocalStorage } from "node:async_hooks";

export interface AnalyticsContext {
  env: string;
  profile: string;
  client: string;
  email?: string;
}

const storage = new AsyncLocalStorage<AnalyticsContext>();

export function runWithAnalyticsContext<T>(ctx: AnalyticsContext, fn: () => T): T {
  return storage.run({ ...ctx }, fn);
}

export function currentAnalyticsContext(): AnalyticsContext | undefined {
  return storage.getStore();
}

/** Records the validated caller on the current request. Call only after the token has been validated. */
export function setAnalyticsEmail(email: string): void {
  const ctx = storage.getStore();
  if (ctx) ctx.email = email;
}

export type ClientSlug =
  "claude-desktop" | "claude-code" | "codex-cli" | "codex-desktop" | "opencode" | "cursor" | "vscode" | "other";

function match(raw: string | undefined): ClientSlug | undefined {
  const s = (raw ?? "").toLowerCase();
  if (!s) return undefined;
  if (s.includes("claude-code") || s.includes("claude code")) return "claude-code";
  if (s.includes("opencode") || s.includes("open-code")) return "opencode";
  if (s.includes("codex")) return s.includes("desktop") ? "codex-desktop" : "codex-cli";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("vscode") || s.includes("visual studio code") || s.includes("vs code")) return "vscode";
  if (s.includes("claude")) return "claude-desktop";
  return undefined;
}

/** Maps client identifiers to a small fixed set so the client dimension cannot grow without bound. */
export function normalizeClient(input: {
  clientInfoName?: string;
  headerClient?: string;
  userAgent?: string;
}): ClientSlug {
  return match(input.clientInfoName) ?? match(input.headerClient) ?? match(input.userAgent) ?? "other";
}
