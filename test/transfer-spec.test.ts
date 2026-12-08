import { strict as assert } from "node:assert";
import test from "node:test";

import { BinaryTdeiDownloads } from "../src/adapters/binary-tdei-downloads.js";
import { DirectMultipartTdeiMutations } from "../src/adapters/direct-multipart-tdei-mutations.js";
import { HttpTdeiOperations } from "../src/adapters/http-tdei-operations.js";
import { SemanticIntentModule } from "../src/intents/semantic-intent-module.js";
import { OpenApiMcpClient } from "../src/openapi/openapi-mcp-client.js";
import { MAX_TRANSFER_BYTES, REDACTED_BEARER, type TransferSpec } from "../src/tdei-shared/transfer-spec.js";
import { parseCurl } from "./helpers/curl-parse.js";

const API = "https://api-dev.tdei.us";
const TOKEN = "real.secret.token";
const ctx = { accessToken: TOKEN };

/** The transfer and the curl must describe one request; the bearer must be redacted in `transfer` only. */
function assertSameRequest(transfer: TransferSpec, curlCommand: string, expected: { fileField?: string } = {}) {
  const curl = parseCurl(curlCommand);
  assert.equal(transfer.method, curl.method);
  assert.equal(transfer.url, curl.url);
  assert.equal(curl.headers.Authorization, `Bearer ${TOKEN}`, "curl keeps the real bearer");
  assert.equal(transfer.headers.Authorization, `Bearer ${REDACTED_BEARER}`);
  assert.ok(!JSON.stringify(transfer).includes(TOKEN), "transfer never contains the real bearer");
  if (transfer.direction === "upload") {
    if (transfer.body_from_file) {
      assert.equal(curl.bodyFile, transfer.file_path);
      assert.equal(curl.headers["Content-Type"], transfer.headers["Content-Type"]);
    } else {
      assert.equal(transfer.file_field, expected.fileField);
      assert.equal(curl.files[transfer.file_field as string], transfer.file_path);
    }
    for (const extra of transfer.extra_files ?? []) assert.equal(curl.files[extra.field], extra.file_path);
    assert.deepEqual(curl.fields, transfer.form_fields ?? {});
    assert.equal(transfer.max_bytes, MAX_TRANSFER_BYTES);
    assert.ok((transfer.accepted_extensions ?? []).includes(".zip") || transfer.body_from_file);
    assert.equal(transfer.file_field === undefined && !transfer.body_from_file, false);
  } else {
    assert.equal(transfer.method, "GET");
    assert.equal(transfer.file_field, undefined);
    assert.ok(transfer.suggested_filename);
  }
}

test("tdei_validate_dataset returns a transfer equal to its curl", async () => {
  const mutations = new DirectMultipartTdeiMutations({ baseUrl: API });
  for (const dataType of ["osw", "flex", "pathways"] as const) {
    const result = await mutations.validateDataset(
      { dataType, asset: { kind: "local_path", path: "/data/city.zip" } },
      ctx,
    );
    assertSameRequest(result.transfer, result.curlCommand, { fileField: "dataset" });
    assert.match(result.instruction, /transfer/);
  }
});

test("tdei_upload_dataset transfer carries the metadata file part, query and changeset", async () => {
  const mutations = new DirectMultipartTdeiMutations({ baseUrl: API });
  const metadata = { dataset_detail: { name: "City's sidewalks", version: "1.0" } };
  const result = await mutations.uploadDataset(
    {
      dataType: "osw",
      asset: { kind: "local_path", path: "/data/osw.zip" },
      projectGroupId: "pg-1",
      serviceId: "svc-1",
      metadata,
      derivedFromDatasetId: "ds-0",
      changeset: { kind: "local_path", path: "/data/changes.zip" },
    },
    ctx,
  );
  assertSameRequest(result.transfer, result.curlCommand, { fileField: "dataset" });
  assert.equal(result.transfer.url, `${API}/api/v1/osw/upload/pg-1/svc-1?derived_from_dataset_id=ds-0`);
  assert.deepEqual(result.transfer.form_file_parts?.metadata, {
    filename: "metadata.json",
    content_type: "application/json",
    content: JSON.stringify(metadata),
  });
  assert.deepEqual(result.transfer.extra_files, [{ field: "changeset", file_path: "/data/changes.zip" }]);
  assert.ok(result.curlCommand.includes("metadata=@-;filename=metadata.json"), "curl output is unchanged");
});

test("file-based jobs (sanitize, convert osw, convert pathways) return transfer + curl instead of failing", async () => {
  const ops = new HttpTdeiOperations(API, fetch, 1000);
  const cases: Array<[string, Record<string, { kind: "local_path"; path: string }>, Record<string, string>, string]> = [
    ["sanitizeOswFile", { dataset: { kind: "local_path", path: "/d/a.zip" } }, {}, "dataset"],
    [
      "oswOnDemandFormat",
      { file: { kind: "local_path", path: "/d/map.osm" } },
      { source_format: "osm", target_format: "osw" },
      "file",
    ],
    ["convertGtfsPathways", { dataset: { kind: "local_path", path: "/d/dxf.zip" } }, { crs: "EPSG:2926" }, "dataset"],
  ];
  for (const [operation, assets, fields, fileField] of cases) {
    const job = (await ops.launchJob({ operation, assets, fields }, ctx)) as unknown as {
      transfer: TransferSpec;
      curlCommand: string;
    };
    assertSameRequest(job.transfer, job.curlCommand, { fileField });
    assert.deepEqual(job.transfer.form_fields ?? {}, fields);
  }
});

test("tdei_download_dataset and job_download return a download transfer equal to their curl", async () => {
  const downloads = new BinaryTdeiDownloads({ baseUrl: API });
  for (const [tool, input] of [
    ["getOswFile", { tdei_dataset_id: "abc", format: "osm" }],
    ["getGtfsFlexFile", { tdei_dataset_id: "abc" }],
    ["job_download", { job_id: "job-1", file: "levels/1.json" }],
  ] as const) {
    const result = await downloads.download(tool, input, ctx);
    assertSameRequest(result.transfer, result.curlCommand);
    assert.equal(result.transfer.response, "binary");
  }
  const module = new SemanticIntentModule({
    operations: {
      async searchDatasets() {
        return [];
      },
      async listServices() {
        return [];
      },
      async listProjectGroups() {
        return [];
      },
      async listJobs() {
        return [];
      },
    },
    places: {
      async forwardGeocode() {
        return [];
      },
    },
    apiUrl: API,
  });
  const result = await module.downloadDataset(
    { tdeiDatasetId: "80296cbe-53ac-463b-b5f6-dad8b8e5e788", dataType: "osw" },
    ctx,
  );
  assert.equal(result.status, "complete");
  if (result.status !== "complete" || !result.data.transfer || !result.data.curlCommand) throw new Error("no transfer");
  assertSameRequest(result.data.transfer, result.data.curlCommand);
  assert.equal(parseCurl(result.data.curlCommand).output, result.data.filePath);
});

test("tdei_download_feedbacks returns a csv download transfer equal to its curl", async () => {
  const module = new SemanticIntentModule({
    operations: {
      async searchDatasets() {
        return [];
      },
      async listServices() {
        return [];
      },
      async listProjectGroups() {
        return [];
      },
      async listJobs() {
        return [];
      },
      async downloadFeedbacks() {
        return { text: "id,status\n1,open\n" };
      },
    },
    places: {
      async forwardGeocode() {
        return [];
      },
    },
    apiUrl: API,
  });
  const result = await module.downloadFeedbacks(
    { projectGroupId: "pg-1", status: "open", fromDate: "2026-01-01" },
    ctx,
  );
  assert.equal(result.status, "complete");
  if (result.status !== "complete") throw new Error("expected complete");
  assertSameRequest(result.data.transfer, result.data.curlCommand);
  assert.equal(result.data.transfer.response, "csv");
  assert.equal(
    result.data.transfer.url,
    `${API}/api/v1/osw/dataset-viewer/feedbacks/download/pg-1?from_date=2026-01-01&status=open`,
  );
});

function workspaceClient() {
  const spec = {
    paths: {
      "/api/v1/workspaces/from-file": {
        post: {
          operationId: "create_workspace_from_file_api_v1_workspaces_from_file_post",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file", "type", "title", "tdeiProjectGroupId"],
                  properties: {
                    file: { type: "string", contentMediaType: "application/octet-stream" },
                    type: { type: "string" },
                    title: { type: "string" },
                    tdeiProjectGroupId: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
      "/api/v1/workspaces/{workspace_id}/tasking/projects/{project_id}/aoi": {
        post: {
          operationId: "upload_project_aoi_api_v1_workspaces__workspace_id__tasking_projects__project_id__aoi_post",
          parameters: [
            { name: "workspace_id", in: "path", required: true, schema: { type: "integer" } },
            { name: "project_id", in: "path", required: true, schema: { type: "integer" } },
          ],
          requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
  };
  const sent: unknown[] = [];
  const client = new OpenApiMcpClient({
    apiUrl: "https://ws.test",
    loadSpec: async () => spec,
    headersProvider: async () => ({ Authorization: `Bearer ${TOKEN}` }),
    operationName: (id) => id.slice(0, id.indexOf("_api_v1_")),
    fileBodyOperations: new Set(["upload_project_aoi"]),
    fetchImpl: (async (...args: unknown[]) => {
      sent.push(args);
      return new Response("{}");
    }) as typeof fetch,
    logger: () => undefined,
  });
  return { client, sent };
}

async function payload(result: { content: Array<Record<string, unknown>> }) {
  return JSON.parse(result.content[0]?.text as string) as { transfer: TransferSpec; curlCommand: string };
}

test("create_workspace_from_file returns a transfer instead of refusing, and sends nothing", async () => {
  const { client, sent } = workspaceClient();
  const out = await payload(
    await client.callTool("create_workspace_from_file", {
      file: "/data/ws.zip",
      type: "osw",
      title: "Oak Harbor",
      tdeiProjectGroupId: "pg-1",
    }),
  );
  assertSameRequest(out.transfer, out.curlCommand, { fileField: "file" });
  assert.deepEqual(out.transfer.form_fields, { type: "osw", title: "Oak Harbor", tdeiProjectGroupId: "pg-1" });
  assert.equal(out.transfer.url, "https://ws.test/api/v1/workspaces/from-file");
  assert.equal(sent.length, 0);
});

test("upload_project_aoi accepts file_path and returns a raw-body transfer", async () => {
  const { client, sent } = workspaceClient();
  const tools = (await client.listTools()).tools;
  const aoi = tools.find((tool) => tool.name === "upload_project_aoi");
  assert.ok(aoi);
  assert.ok((aoi.inputSchema.properties as Record<string, unknown>).file_path);
  assert.ok(!(aoi.inputSchema.required as string[]).includes("requestBody"));
  const out = await payload(
    await client.callTool("upload_project_aoi", { workspace_id: 7, project_id: 3, file_path: "/data/aoi.geojson" }),
  );
  assertSameRequest(out.transfer, out.curlCommand);
  assert.equal(out.transfer.body_from_file, true);
  assert.equal(out.transfer.url, "https://ws.test/api/v1/workspaces/7/tasking/projects/3/aoi");
  assert.equal(sent.length, 0);
});

test("a relative or unsafe file path is refused", async () => {
  const { client } = workspaceClient();
  await assert.rejects(
    client.callTool("create_workspace_from_file", { file: "ws.zip", type: "osw", title: "t", tdeiProjectGroupId: "p" }),
    /absolute/,
  );
});
