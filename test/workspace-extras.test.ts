import { strict as assert } from "node:assert";
import test from "node:test";

import { WorkspaceExtrasClient } from "../src/tdei-workspace/extras-client.js";
import type { OpenApiClientLike } from "../src/tdei-user/composite-client.js";

function fakeInner(toolNames: string[], team: unknown = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const inner: OpenApiClientLike = {
    async listTools() {
      return {
        tools: toolNames.map((name) => ({
          name,
          inputSchema: { type: "object", properties: { overrideConflicts: { type: "boolean" } } },
        })),
      };
    },
    async callTool(name, args) {
      calls.push({ name, args });
      return {
        content: [{ type: "text", text: JSON.stringify(name === "get_team_for_workspace" ? team : { ok: true }) }],
      };
    },
    close: async () => undefined,
    isConnected: () => true,
    refresh: async () => false,
  };
  return { inner, calls };
}

function client(inner: OpenApiClientLike, fetchImpl?: typeof fetch) {
  return new WorkspaceExtrasClient(inner, {
    apiUrl: "https://ws.example.test/",
    headersProvider: async () => ({ Authorization: "Bearer t" }),
    environment: "dev",
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

const parse = (result: { content: Array<Record<string, unknown>> }) =>
  JSON.parse(String(result.content[0]!.text)) as Record<string, unknown>;

test("extra tools are listed read-only; the join link needs get_team_for_workspace", async () => {
  const withTeam = await client(fakeInner(["get_team_for_workspace", "update_workspace"]).inner).listTools();
  const names = new Set(withTeam.tools.map((tool) => tool.name));
  for (const name of ["get_team_join_link", "list_workspace_changesets", "get_changeset"]) {
    assert.ok(names.has(name), name);
    assert.equal(withTeam.tools.find((tool) => tool.name === name)?.readOnly, true);
  }
  const without = await client(fakeInner(["update_workspace"]).inner).listTools();
  assert.ok(!without.tools.some((tool) => tool.name === "get_team_join_link"));
});

test("get_team_join_link returns the campaign code from the team, never invents one", async () => {
  const withCode = fakeInner(["get_team_for_workspace"], {
    name: "Field crew",
    member_count: 3,
    campaign: { id: "c-1", code: "ABC123" },
  });
  const result = parse(await client(withCode.inner).callTool("get_team_join_link", { workspace_id: 7, team_id: 2 }));
  assert.equal(result.campaignCode, "ABC123");
  assert.deepEqual(result.qrPayload, { workspaceId: 7, teamId: 2, campaignCode: "ABC123" });
  assert.deepEqual(withCode.calls[0], { name: "get_team_for_workspace", args: { workspace_id: 7, team_id: 2 } });

  const none = fakeInner(["get_team_for_workspace"], { name: "No campaign", campaign: null });
  const empty = parse(await client(none.inner).callTool("get_team_join_link", { workspace_id: 7, team_id: 2 }));
  assert.equal(empty.campaignCode, null);
  await assert.rejects(
    client(none.inner).callTool("get_team_join_link", { workspace_id: "x", team_id: 2 }),
    /workspace_id/,
  );
});

test("update_workspace refuses overrideConflicts without confirm and says so before any request", async () => {
  const { inner, calls } = fakeInner(["update_workspace"]);
  const wrapped = client(inner);
  const listed = (await wrapped.listTools()).tools.find((tool) => tool.name === "update_workspace");
  assert.ok(listed);
  assert.ok((listed.inputSchema as { properties: Record<string, unknown> }).properties.confirm);
  await assert.rejects(
    wrapped.callTool("update_workspace", { workspace_id: 1, overrideConflicts: true }),
    /confirm: true/,
  );
  assert.equal(calls.length, 0);
  await wrapped.callTool("update_workspace", { workspace_id: 1, overrideConflicts: true, confirm: true });
  await wrapped.callTool("update_workspace", { workspace_id: 1, title: "t", overrideConflicts: false });
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      { workspace_id: 1, overrideConflicts: true },
      { workspace_id: 1, title: "t", overrideConflicts: false },
    ],
  );
});

test("list_workspace_changesets calls the OSM API with filters and shapes the output", async () => {
  const urls: URL[] = [];
  const headers: Headers[] = [];
  const fetchImpl = (async (input: URL, init: RequestInit) => {
    urls.push(new URL(String(input)));
    headers.push(new Headers(init.headers));
    return new Response(
      JSON.stringify({
        changesets: [
          {
            id: 11,
            user: "ann",
            uid: 5,
            created_at: "2026-12-02T00:00:00Z",
            closed_at: "2026-12-02T01:00:00Z",
            comments_count: 2,
            tags: { review: "flagged" },
          },
          { id: 10, user: "bob", uid: 6, created_at: "2026-12-01T00:00:00Z", open: true, tags: {} },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const wrapped = client(fakeInner(["get_team_for_workspace"]).inner, fetchImpl);

  const all = parse(
    await wrapped.callTool("list_workspace_changesets", {
      workspace_id: 9,
      author: "ann",
      created_after: "2026-12-01",
      state: "closed",
      limit: 2,
    }),
  );
  assert.equal(urls[0]!.pathname, "/workspace/9/api/0.6/changesets.json");
  assert.equal(urls[0]!.searchParams.get("display_name"), "ann");
  assert.match(urls[0]!.searchParams.get("time") ?? "", /^2026-12-01T00:00:00\.000Z$/);
  assert.equal(urls[0]!.searchParams.get("closed"), "true");
  assert.equal(headers[0]!.get("Authorization"), "Bearer t");
  assert.equal(all.count, 2);
  assert.deepEqual((all.changesets as Array<Record<string, unknown>>)[0], {
    id: 11,
    author: "ann",
    authorId: 5,
    createdAt: "2026-12-02T00:00:00Z",
    closedAt: "2026-12-02T01:00:00Z",
    open: false,
    commentsCount: 2,
    changesCount: null,
    tags: { review: "flagged" },
  });
  assert.deepEqual(all.nextPage, { created_before: "2026-12-01T00:00:00Z" });

  const tagged = parse(
    await wrapped.callTool("list_workspace_changesets", { workspace_id: 9, tag_key: "review", tag_value: "flagged" }),
  );
  assert.equal(tagged.count, 1);
  const byId = parse(await wrapped.callTool("list_workspace_changesets", { workspace_id: 9, author: "42" }));
  assert.ok(byId.count);
  assert.equal(urls[2]!.searchParams.get("user"), "42");
  await assert.rejects(
    wrapped.callTool("list_workspace_changesets", { workspace_id: 9, created_after: "nope" }),
    /ISO 8601/,
  );
});

test("changeset requests surface upstream failures", async () => {
  const fetchImpl = (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(
    client(fakeInner([]).inner, fetchImpl).callTool("get_changeset", { workspace_id: 1, changeset_id: 5 }),
    /403/,
  );
});
