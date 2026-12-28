import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import { runWithAnalyticsContext } from "../src/analytics/context.js";
import { loggedFetch, logToolCalls, userTag } from "../src/mcp/tool-call-log.js";

const DUMMY = "a".repeat(32);

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

test("the user tag is stable, keyed and case-insensitive", () => {
  assert.match(userTag("a@example.com", DUMMY), /^[0-9a-f]{10}$/);
  assert.equal(userTag("A@Example.com ", DUMMY), userTag("a@example.com", DUMMY));
  assert.notEqual(userTag("a@example.com", "b".repeat(32)), userTag("a@example.com", DUMMY));
});

test("tool and API calls log names, outcome, client and user tag only", async () => {
  const server = new McpServer({ name: "t", version: "1" });
  logToolCalls(server);
  server.registerTool("good", {}, async () => {
    const fetchImpl = (async () => new Response("x", { status: 504 })) as typeof fetch;
    await loggedFetch(fetchImpl, "https://api.example.test/api/v1/datasets?name=private", { method: "GET" });
    return text("secret-result");
  });
  server.registerTool("boom", {}, async () => {
    throw new Error("kaput");
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1" });

  const lines: string[] = [];
  const original = console.error;
  const previous = process.env.TDEI_LOG_API_KEY;
  process.env.TDEI_LOG_API_KEY = DUMMY;
  console.error = (line: string) => void lines.push(line);
  try {
    await runWithAnalyticsContext(
      { env: "dev", profile: "core", client: "codex-cli", email: "a@example.com" },
      async () => {
        await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
        await client.callTool({ name: "good" });
        await client.callTool({ name: "boom" });
      },
    );
  } finally {
    console.error = original;
    if (previous === undefined) delete process.env.TDEI_LOG_API_KEY;
    else process.env.TDEI_LOG_API_KEY = previous;
    await client.close();
  }

  const caller = `client=codex-cli user=${userTag("a@example.com", DUMMY)}`;
  const calls = lines.filter((line) => line.includes(" call "));
  assert.equal(calls.length, 3);
  assert.match(calls[0]!, /api call tool=good method=GET path=\/api\/v1\/datasets status=504 ms=\d+ /);
  assert.match(calls[1]!, /tool call name=good status=ok ms=\d+ /);
  assert.match(calls[2]!, /tool call name=boom status=error ms=\d+ /);
  for (const line of calls) assert.ok(line.endsWith(caller), line);
  assert.ok(!calls.join().match(/private|secret-result|a@example/));
});
