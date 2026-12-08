import { strict as assert } from "node:assert";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import type { TdeiOperations } from "../src/intents/operations.js";
import { registerSemanticTools } from "../src/intents/register-tools.js";
import { SemanticIntentModule } from "../src/intents/semantic-intent-module.js";
import { validateUnionConfig } from "../src/intents/union-config.js";

type LaunchInput = NonNullable<Parameters<NonNullable<TdeiOperations["launchJob"]>>[0]>;

function harness() {
  const launches: LaunchInput[] = [];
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
      async launchJob(input) {
        launches.push(input as LaunchInput);
        return { job_id: "job-1" };
      },
    },
    places: {
      async forwardGeocode() {
        return [];
      },
    },
  });
  return { module, launches };
}

const CONFIG = { snap: { mode: "default", proximity: 1 }, connect: { mode: "off" } };

test("tdei_union_datasets sends config, not proximity", async () => {
  const { module, launches } = harness();
  const result = await module.unionDatasets({
    tdeiDatasetIdOne: "a",
    tdeiDatasetIdTwo: "b",
    config: CONFIG,
    confirm: true,
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(launches[0]?.body, { tdei_dataset_id_one: "a", tdei_dataset_id_two: "b", config: CONFIG });
});

test("tdei_union_datasets answers the removed 4.x fields with the migration message", async () => {
  const { module, launches } = harness();
  for (const removed of [{ proximity: 0.5 }, { entityFilters: { edge: [] } }]) {
    const result = await module.unionDatasets({
      tdeiDatasetIdOne: "a",
      tdeiDatasetIdTwo: "b",
      confirm: true,
      ...removed,
    });
    assert.equal(result.status, "unsupported");
    if (result.status !== "unsupported") throw new Error("expected unsupported");
    assert.match(result.reason, /no longer supported/);
    assert.match(result.reason, /config/);
  }
  assert.equal(launches.length, 0);
});

test("tdei_union_datasets rejects an invalid config and identical datasets before launching", async () => {
  const { module, launches } = harness();
  const bad = await module.unionDatasets({
    tdeiDatasetIdOne: "a",
    tdeiDatasetIdTwo: "b",
    confirm: true,
    config: { snapping: {} },
  });
  assert.equal(bad.status, "unsupported");
  const same = await module.unionDatasets({ tdeiDatasetIdOne: "a", tdeiDatasetIdTwo: "a", confirm: true });
  assert.equal(same.status, "unsupported");
  assert.equal(launches.length, 0);
});

test("union config limits: sections, 15 rules per stage, 0 to 5 m distances", () => {
  assert.deepEqual(validateUnionConfig(CONFIG), []);
  assert.match(validateUnionConfig({ snapping: {} })[0] ?? "", /unknown section 'snapping'/);
  const rules = Array.from({ length: 16 }, (_, index) => ({ name: `r${index}` }));
  assert.match(validateUnionConfig({ connect: { mode: "custom", rules } })[0] ?? "", /at most 15 rules/);
  assert.match(validateUnionConfig({ snap: { mode: "default", proximity: 9 } })[0] ?? "", /0 to 5/);
  assert.match(validateUnionConfig({ dedup: { rules: [{ proximity: -1 }] } })[0] ?? "", /0 to 5/);
  assert.match(validateUnionConfig("nope")[0] ?? "", /must be an object/);
  assert.match(validateUnionConfig({ snap: { note: "x".repeat(70_000) } })[0] ?? "", /64 KB/);
});

test("tdei_spatial_join passes the API's filter, aggregate and assignment fields", async () => {
  const { module, launches } = harness();
  await module.spatialJoin({
    targetDatasetId: "t",
    targetDimension: "edge",
    sourceDatasetId: "s",
    sourceDimension: "point",
    joinCondition: "ST_Contains(ST_Buffer(geometry_target, 5), geometry_source)",
    joinFilterTarget: "highway='footway'",
    joinFilterSource: "highway='street_lamp'",
    aggregate: ["array_agg(highway) as lamps"],
    assignmentMethod: "exclusive",
  });
  assert.deepEqual(launches[0]?.body, {
    target_dataset_id: "t",
    target_dimension: "edge",
    source_dataset_id: "s",
    source_dimension: "point",
    join_condition: "ST_Contains(ST_Buffer(geometry_target, 5), geometry_source)",
    join_filter_target: "highway='footway'",
    join_filter_source: "highway='street_lamp'",
    aggregate: ["array_agg(highway) as lamps"],
    assignment_method: "exclusive",
  });
});

test("the registered tdei_union_datasets tool schema has config and no silent proximity drop", async () => {
  const { module, launches } = harness();
  const server = new McpServer({ name: "t", version: "1" });
  registerSemanticTools(server, module);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tools = (await client.listTools()).tools;
  const union = tools.find((tool) => tool.name === "tdei_union_datasets");
  assert.ok(union?.description?.includes("config"));
  assert.ok(union);
  assert.ok((union.inputSchema.properties as Record<string, unknown>).config);
  const response = await client.callTool({
    name: "tdei_union_datasets",
    arguments: { tdeiDatasetIdOne: "a", tdeiDatasetIdTwo: "b", confirm: true, proximity: 1 },
  });
  const text = (response.content as Array<{ text: string }>)[0]?.text ?? "";
  assert.match(text, /no longer supported/);
  assert.equal(launches.length, 0);
});
