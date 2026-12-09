import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.TDEI_SESSION_DIR = mkdtempSync(join(tmpdir(), "tdei-analytics-sessions-"));

import { runWithAnalyticsContext } from "../src/analytics/context.js";
import { instrumentToolHandler } from "../src/analytics/instrument.js";
import { setRecorder, type UsageEvent, type UsageRecorder } from "../src/analytics/recorder.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

function stubRecorder(): { events: UsageEvent[]; install(): void; uninstall(): void } {
  const events: UsageEvent[] = [];
  const stub = {
    recordCall: (e: UsageEvent) => events.push(e),
    start() {},
    async stop() {},
  } as unknown as UsageRecorder;
  return { events, install: () => setRecorder(stub), uninstall: () => setRecorder(undefined) };
}

const ctx = { env: "dev", profile: "core", client: "claude-code", email: "a@x.com" };

test("a successful call records tool, env, profile, client and sizes", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const handler = instrumentToolHandler("tdei_find_datasets", async (_args: unknown) => ({
      content: [{ type: "text", text: "hello" }],
    }));
    await runWithAnalyticsContext(ctx, () => handler({ q: "x" }));
    assert.equal(rec.events.length, 1);
    const [e] = rec.events;
    assert.equal(e?.tool, "tdei_find_datasets");
    assert.equal(e?.env, "dev");
    assert.equal(e?.profile, "core");
    assert.equal(e?.client, "claude-code");
    assert.equal(e?.email, "a@x.com");
    assert.equal(e?.isError, false);
    assert.ok((e?.reqBytes ?? 0) > 0 && (e?.respBytes ?? 0) > 0);
  } finally {
    rec.uninstall();
  }
});

test("an isError result is recorded as an error", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const handler = instrumentToolHandler("t", async (_a: unknown) => ({ isError: true, content: [] }));
    await runWithAnalyticsContext(ctx, () => handler({}));
    assert.equal(rec.events[0]?.isError, true);
  } finally {
    rec.uninstall();
  }
});

test("a throwing handler records an error and rethrows the same error", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const boom = new Error("boom");
    const handler = instrumentToolHandler("t", async (_a: unknown): Promise<unknown> => {
      throw boom;
    });
    await assert.rejects(
      () => runWithAnalyticsContext(ctx, () => handler({})),
      (error) => error === boom,
    );
    assert.equal(rec.events[0]?.isError, true);
  } finally {
    rec.uninstall();
  }
});

test("no context means nothing is recorded, and the result is unchanged", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const handler = instrumentToolHandler("t", async (_a: unknown) => "ok");
    assert.equal(await handler({}), "ok");
    assert.equal(rec.events.length, 0);
  } finally {
    rec.uninstall();
  }
});

test("a context without an email is recorded with no email (the recorder files it as anonymous)", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const handler = instrumentToolHandler("t", async (_a: unknown) => "ok");
    await runWithAnalyticsContext({ env: "dev", profile: "core", client: "other" }, () => handler({}));
    assert.equal(rec.events[0]?.email, undefined);
  } finally {
    rec.uninstall();
  }
});

test("argument values never reach the recorder", async () => {
  const rec = stubRecorder();
  rec.install();
  try {
    const handler = instrumentToolHandler("t", async (_a: unknown) => ({
      content: [{ type: "text", text: "result-secret" }],
    }));
    await runWithAnalyticsContext(ctx, () => handler({ password: "arg-secret" }));
    const text = JSON.stringify(rec.events);
    assert.ok(!text.includes("arg-secret") && !text.includes("result-secret"));
  } finally {
    rec.uninstall();
  }
});

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (email: string) =>
  `${enc({ alg: "none" })}.${enc({ sub: "u1", email, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

test("over HTTP a bearer tools/call records the lower-cased token email and the header client", async () => {
  const rec = stubRecorder();
  rec.install();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/v1/project-groups")) {
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const res = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${jwt("Alice@X.com")}`,
        "X-TDEI-MCP-Client": "opencode",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tdei_list_my_project_groups", arguments: {} },
      }),
    });
    await res.text();
    assert.equal(rec.events.length, 1);
    const [e] = rec.events;
    assert.equal(e?.tool, "tdei_list_my_project_groups");
    assert.equal(e?.email?.toLowerCase(), "alice@x.com");
    assert.equal(e?.client, "opencode");
    assert.equal(e?.profile, "core");
  } finally {
    globalThis.fetch = originalFetch;
    rec.uninstall();
    await handle.close();
  }
});
