import { strict as assert } from "node:assert";
import test from "node:test";

import { serveTestHttp } from "./helpers/test-http-server.js";

const SPEC = {
  openapi: "3.0.0",
  info: { title: "core", version: "1" },
  paths: {
    "/api/v1/api-versions": {
      get: { operationId: "listApiVersions", responses: { "200": { description: "ok" } } },
    },
    "/api/v1/launch": {
      post: { operationId: "launchThing", responses: { "200": { description: "ok" } } },
    },
  },
};

type Listed = { name: string; annotations?: { readOnlyHint?: boolean } };

test("only read tools carry readOnlyHint", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev", loadOpenApiSpec: async () => SPEC });
  try {
    const response = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const text = await response.text();
    const json = text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "");
    const tools = (JSON.parse(json) as { result: { tools: Listed[] } }).result.tools;
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    assert.equal(byName["listApiVersions"]?.annotations?.readOnlyHint, true);
    assert.notEqual(byName["launchThing"]?.annotations?.readOnlyHint, true);
    assert.equal(byName["tdei_find_datasets"]?.annotations?.readOnlyHint, true);
    for (const name of [
      "tdei_upload_dataset",
      "tdei_delete_dataset",
      "tdei_validate_dataset",
      "tdei_regenerate_api_key",
    ]) {
      assert.ok(byName[name], `${name} is listed`);
      assert.notEqual(byName[name]?.annotations?.readOnlyHint, true, name);
    }
  } finally {
    await handle.close();
  }
});
