import { strict as assert } from "node:assert";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import { SEMANTIC_READ_ONLY_TOOLS } from "../src/intents/read-only-tools.js";
import {
  registerTdeiWorkspaceOpenApiTools,
  WORKSPACE_READ_ONLY_OPERATIONS,
} from "../src/tdei-workspace/register-openapi-tools.js";

const tool = (name: string, readOnly = false) => ({
  name,
  description: name,
  inputSchema: { type: "object" as const, properties: {} },
  ...(readOnly ? { readOnly: true } : {}),
});

test("pure pre-check workspace tools are read-only; writers and job creators are not", async () => {
  const client = {
    async listTools() {
      return {
        tools: [
          tool("check_workspace_name"),
          tool("check_workspace_create"),
          tool("validate_tasks"),
          tool("generate_grid"),
          tool("validate_project_name", true),
          tool("save_tasks"),
          tool("create_workspace"),
          tool("create_workspace_from_file"),
          tool("export_workspace_to_tdei_job"),
          tool("reset_task"),
          tool("resolve_changeset"),
        ],
      };
    },
    async callTool() {
      return { content: [] };
    },
  };
  const server = new McpServer({ name: "ws", version: "1" });
  await registerTdeiWorkspaceOpenApiTools(server, client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const byName = Object.fromEntries((await mcp.listTools()).tools.map((t) => [t.name, t]));
  for (const name of [
    "check_workspace_name",
    "check_workspace_create",
    "validate_tasks",
    "validate_project_name",
    "generate_grid",
  ]) {
    assert.equal(byName[name]?.annotations?.readOnlyHint, true, `${name} is read-only`);
  }
  for (const name of [
    "save_tasks",
    "create_workspace",
    "create_workspace_from_file",
    "reset_task",
    "resolve_changeset",
  ]) {
    assert.notEqual(byName[name]?.annotations?.readOnlyHint, true, `${name} is not read-only`);
  }
});

test("the read-only workspace list contains only checks and previews", () => {
  assert.deepEqual([...WORKSPACE_READ_ONLY_OPERATIONS].sort(), [
    "check_workspace_create",
    "check_workspace_name",
    "generate_grid",
    "validate_tasks",
  ]);
  assert.ok(SEMANTIC_READ_ONLY_TOOLS.has("tdei_check_dataset_incline"));
  for (const writer of ["tdei_validate_dataset", "tdei_upload_dataset", "tdei_sanitize_dataset"]) {
    assert.ok(!SEMANTIC_READ_ONLY_TOOLS.has(writer), writer);
  }
});
