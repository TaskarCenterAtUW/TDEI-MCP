import { strict as assert } from "node:assert";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseToolResult } from "../src/cli/mcp.js";
import { cli } from "./helpers/cli.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

const TOKEN = "secret-token-value-123";
const originalFetch = globalThis.fetch;
const op = (operationId: string) => ({ operationId, responses: { "200": { description: "ok" } } });
const SPEC = {
  openapi: "3.0.0",
  info: { title: "core", version: "1" },
  paths: {
    "/api/v1/api-versions": { get: op("listApiVersions") },
    "/api/v1/launch": { post: op("launchThing") },
    "/api/v1/broken": { get: op("brokenThing") },
  },
};

async function withServer(run: (url: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url).pathname;
    const auth = request.headers.get("Authorization") ?? "";
    if (path === "/api/v1/project-groups") return Response.json([]);
    if (path === "/api/v1/api-versions" || path === "/api/v1/launch") {
      seen.push(`${path} ${auth}`);
      return Response.json({ ok: true });
    }
    if (path === "/api/v1/broken") return new Response(`rejected ${auth}`, { status: 500 });
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev", loadOpenApiSpec: async () => SPEC });
  try {
    await run(handle.url, seen);
  } finally {
    await handle.close();
    globalThis.fetch = originalFetch;
  }
}

const signedIn = (url: string) => ({ url, env: { TDEI_TOKEN: TOKEN } });

test("a read tool runs with the caller's token and prints JSON", async () => {
  await withServer(async (url, seen) => {
    const result = await cli(["call", "listApiVersions", "--env", "dev"], signedIn(url));
    assert.equal(result.code, 0, result.stderr);
    JSON.parse(result.stdout);
    assert.deepEqual(seen, [`/api/v1/api-versions Bearer ${TOKEN}`]);
  });
});

test("a write tool needs --yes", async () => {
  await withServer(async (url, seen) => {
    const refused = await cli(["call", "launchThing", "--env", "dev"], signedIn(url));
    assert.deepEqual([refused.code, refused.stdout, seen], [4, "", []]);
    const allowed = await cli(["call", "launchThing", "--env", "dev", "--yes"], signedIn(url));
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(seen.length, 1);
  });
});

test("no token exits 3 and names the login command", async () => {
  await withServer(async (url, seen) => {
    const result = await cli(["call", "listApiVersions", "--env", "dev"], { url });
    assert.deepEqual([result.code, result.stdout, seen], [3, "", []]);
    assert.match(result.stderr, /tdei auth login --env dev/);
  });
});

test("bad arguments and unknown tools exit 2", async () => {
  await withServer(async (url) => {
    const file = join(mkdtempSync(join(tmpdir(), "tdei-args-")), "a.json");
    writeFileSync(file, "{}");
    for (const extra of [
      ["--args", "{"],
      ["--args", "[]"],
      ["--args", "{}", "--args-file", file],
      ["--args-file", `${file}.missing`],
    ]) {
      const result = await cli(["call", "listApiVersions", "--env", "dev", ...extra], signedIn(url));
      assert.deepEqual([result.code, result.stdout], [2, ""], extra.join(" "));
    }
    const unknown = await cli(["call", "nope", "--env", "dev"], signedIn(url));
    assert.equal(unknown.code, 2);
    const fromFile = await cli(["call", "listApiVersions", "--env", "dev", "--args-file", file], signedIn(url));
    assert.equal(fromFile.code, 0, fromFile.stderr);
  });
});

test("a tool asking for more input does not exit 0", async () => {
  await withServer(async (url) => {
    const result = await cli(["call", "tdei_publish_dataset", "--env", "dev", "--yes"], signedIn(url));
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.equal((JSON.parse(result.stdout) as { status: string }).status, "needs_input");
  });
});

test("a failing tool exits 1 and never prints the token", async () => {
  await withServer(async (url) => {
    const result = await cli(["call", "brokenThing", "--env", "dev"], signedIn(url));
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(TOKEN));
  });
});

const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

test("result statuses map to exit codes", () => {
  assert.equal(parseToolResult(text({ status: "complete" })).exitCode, 0);
  assert.equal(parseToolResult(text({ status: "ambiguous" })).exitCode, 2);
  assert.equal(parseToolResult(text({ status: "unsupported" })).exitCode, 1);
  assert.equal(parseToolResult({ ...text({}), isError: true }).exitCode, 1);
  assert.deepEqual(parseToolResult({ content: [{ type: "text", text: "plain" }] }).value, { text: "plain" });
});
