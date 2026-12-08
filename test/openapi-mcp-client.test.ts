import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { OpenApiMcpClient } from "../src/openapi/openapi-mcp-client.js";

const spec = {
  openapi: "3.0.1",
  paths: {
    "/api/v1/datasets/{dataset_id}": {
      get: {
        operationId: "get-dataset",
        description: "Get one dataset.",
        tags: ["OSW", "Common APIs"],
        parameters: [
          { name: "dataset_id", in: "path", required: true, schema: { type: "string" } },
          { name: "bbox", in: "query", schema: { type: "array", items: { type: "number" } } },
          { name: "include_metadata", in: "query", schema: { type: "boolean" } },
        ],
        responses: { "200": { description: "OK" } },
      },
    },
    "/api/v1/datasets": {
      post: {
        operationId: "createDataset",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string" },
                  active: { type: "boolean" },
                },
              },
            },
          },
        },
        responses: { "201": { description: "Created" } },
      },
    },
  },
};

test("discovers OpenAPI operations as MCP tool definitions", async () => {
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => structuredClone(spec),
    headersProvider: async () => ({ Authorization: "Bearer token" }),
  });

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["get_dataset", "createDataset"],
  );
  const getDataset = tools[0]!;
  assert.match(
    getDataset.description ?? "",
    /^\[OSW, Common APIs\] Get one dataset\. \| Returns: 200\nFields - required: dataset_id\. optional: bbox, include_metadata\.$/,
  );
  assert.deepEqual(getDataset.tags, ["OSW", "Common APIs"]);
  assert.deepEqual(getDataset.inputSchema.required, ["dataset_id"]);
  assert.deepEqual(Object.keys(getDataset.inputSchema.properties as Record<string, unknown>), [
    "dataset_id",
    "bbox",
    "include_metadata",
  ]);
  const create = tools[1]!;
  assert.equal(create.tags, undefined);
  assert.deepEqual(create.inputSchema.required, ["name"]);
});

test("rejects operation IDs that normalize to the same MCP tool name", async () => {
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => ({
      openapi: "3.0.1",
      paths: {
        "/one": { get: { operationId: "get-pet", responses: {} } },
        "/two": { get: { operationId: "get_pet", responses: {} } },
      },
    }),
  });
  await assert.rejects(() => client.listTools(), /operation name collision.*get_pet/i);
});

test("keeps the first operation when a backend repeats one operationId across methods (FastAPI catch-all)", async () => {
  const logs: string[] = [];
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    logger: (message) => logs.push(message),
    loadSpec: async () => ({
      openapi: "3.1.0",
      paths: {
        "/mine": { get: { operationId: "get_mine", responses: {} } },
        "/{full_path}": {
          get: { operationId: "catch_all__full_path__head", responses: {} },
          post: { operationId: "catch_all__full_path__head", responses: {} },
          head: { operationId: "catch_all__full_path__head", responses: {} },
        },
      },
    }),
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["catch_all__full_path__head", "get_mine"]);
  assert.ok(logs.some((l) => /duplicate operationId.*catch_all__full_path__head/i.test(l)));
});

test("executes path and repeated query parameters with the current bearer", async () => {
  let request: Request | undefined;
  let tokens = 0;
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => structuredClone(spec),
    headersProvider: async () => ({ Authorization: `Bearer token-${++tokens}` }),
    fetchImpl: async (input, init) => {
      request = new Request(input, init);
      return Response.json({ id: "dataset/1" });
    },
  });

  const result = await client.callTool("get_dataset", {
    dataset_id: "dataset/1",
    bbox: [-122.4, 47.5, -122.2, 47.7],
    include_metadata: true,
  });

  assert.equal(
    request?.url,
    "https://api.example.test/api/v1/datasets/dataset%2F1?bbox=-122.4&bbox=47.5&bbox=-122.2&bbox=47.7&include_metadata=true",
  );
  assert.equal(request?.headers.get("Authorization"), "Bearer token-1");
  assert.deepEqual(JSON.parse(result.content[0]!.text), { id: "dataset/1" });
});

test("executes flattened JSON request bodies", async () => {
  let request: Request | undefined;
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => structuredClone(spec),
    headersProvider: async () => ({ Authorization: "Bearer token" }),
    fetchImpl: async (input, init) => {
      request = new Request(input, init);
      return new Response("created", { status: 201, headers: { "Content-Type": "text/plain" } });
    },
  });

  await client.callTool("createDataset", { name: "Seattle", active: true });
  assert.equal(request?.method, "POST");
  assert.equal(request?.headers.get("Content-Type"), "application/json");
  assert.deepEqual(await request?.json(), { name: "Seattle", active: true });
});

test("a binary file path in a multipart request returns a client-side upload instruction and sends nothing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tdei-openapi-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "dataset.zip");
  await writeFile(filePath, Buffer.from([0x50, 0x4b, 0x83]));
  let calledFetch = false;
  const multipartSpec = {
    openapi: "3.0.1",
    paths: {
      "/api/v1/upload": {
        post: {
          operationId: "uploadDataset",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["dataset"],
                  properties: {
                    dataset: { type: "string", format: "binary" },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "202": { description: "Accepted" } },
        },
      },
    },
  };
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => multipartSpec,
    headersProvider: async () => ({ Authorization: "Bearer token" }),
    fetchImpl: async () => {
      calledFetch = true;
      return new Response("must not fetch bytes", { status: 500 });
    },
  });

  const result = await client.callTool("uploadDataset", { dataset: filePath, description: "test" });
  const body = JSON.parse(result.content[0]?.text as string) as {
    curlCommand: string;
    instruction: string;
    transfer: { file_field: string; file_path: string; form_fields: Record<string, string>; headers: object };
  };
  assert.match(body.curlCommand, /curl -X POST "https:\/\/api\.example\.test\/api\/v1\/upload"/);
  assert.match(body.curlCommand, /Bearer token/);
  assert.match(body.instruction, /MCP server is not a relay/);
  assert.equal(body.transfer.file_field, "dataset");
  assert.equal(body.transfer.file_path, filePath);
  assert.deepEqual(body.transfer.form_fields, { description: "test" });
  assert.deepEqual(body.transfer.headers, { Authorization: "Bearer <redacted>" });
  assert.equal(calledFetch, false);
});

test("refuses all binary path strings during multipart upload without fetching", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tdei-openapi-ext-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const badPath = join(directory, "payload.exe");
  await writeFile(badPath, Buffer.from("MZ-forbidden"));
  const multipartSpec = {
    openapi: "3.0.1",
    paths: {
      "/api/v1/upload": {
        post: {
          operationId: "uploadDataset",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["dataset"],
                  properties: {
                    dataset: { type: "string", format: "binary" },
                  },
                },
              },
            },
          },
          responses: { "202": { description: "Accepted" } },
        },
      },
    },
  };
  let calledFetch = false;
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => multipartSpec,
    fetchImpl: async () => {
      calledFetch = true;
      return new Response("must not fetch bytes", { status: 500 });
    },
  });

  await assert.rejects(() => client.callTool("uploadDataset", { dataset: badPath }), /MCP never accepts file bytes/);
  assert.equal(calledFetch, false);
});

test("posts non-binary multipart fields without touching bytes", async () => {
  let attempts = 0;
  const multipartSpec = {
    openapi: "3.0.1",
    paths: {
      "/api/v1/upload": {
        post: {
          operationId: "uploadDataset",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["description"],
                  properties: {
                    dataset: { type: "string", format: "binary" },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "202": { description: "Accepted" } },
        },
      },
    },
  };
  const client = new OpenApiMcpClient({
    apiUrl: "https://api.example.test",
    loadSpec: async () => multipartSpec,
    fetchImpl: async (input, init) => {
      attempts += 1;
      const req = new Request(input, init);
      const form = await req.formData();
      assert.equal(form.get("description"), "test");
      assert.equal(form.get("dataset"), null);
      if (attempts === 1) {
        return new Response("gateway timeout", { status: 503 });
      }
      return new Response("job-123", { status: 202 });
    },
  });

  const result = await client.callTool("uploadDataset", { description: "test" });
  assert.equal(attempts, 2);
  assert.equal(result.content[0]?.text, "job-123");
});
