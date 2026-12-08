import { strict as assert } from "node:assert";
import test from "node:test";

import { compareDatasetRecords, datasetBoundingBox, entityTotals } from "../src/intents/compare-datasets.js";
import { SEMANTIC_READ_ONLY_TOOLS } from "../src/intents/read-only-tools.js";
import { SemanticIntentModule } from "../src/intents/semantic-intent-module.js";
import type { DatasetSearch } from "../src/intents/operations.js";

const AREA = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-122.4, 47.5],
            [-122.2, 47.5],
            [-122.2, 47.7],
            [-122.4, 47.5],
          ],
        ],
      },
    },
  ],
};

function record(id: string, over: Record<string, unknown> = {}, detail: Record<string, unknown> = {}) {
  return {
    tdei_dataset_id: id,
    status: "Publish",
    confidence_level: 0,
    project_group: { name: "PG", tdei_project_group_id: "pg", dataset_viewer_allowed: true },
    service: { name: "Svc", tdei_service_id: "svc" },
    metadata: {
      dataset_detail: {
        name: "Seattle",
        version: "1.0",
        collection_date: "2026-01-01",
        valid_from: "2026-01-01",
        valid_to: "2027-01-01",
        schema_version: "v0.2",
        dataset_area: AREA,
        ...detail,
      },
    },
    ...over,
  };
}

const rows = (entries: Array<[string, string]>) =>
  entries.map(([entity_type, total_entity_count]) => ({ entity_type, total_entity_count }));

test("bounding box comes from dataset_area", () => {
  assert.deepEqual(datasetBoundingBox(record("a")), [-122.4, 47.5, -122.2, 47.7]);
  assert.equal(datasetBoundingBox({ metadata: {} }), undefined);
});

test("a faithful copy matches: only identity fields differ", () => {
  const a = record("a");
  const b = record("b", { status: "Pre-Release", derived_from_dataset_id: "a" });
  const result = compareDatasetRecords({
    idA: "a",
    idB: "b",
    datasetA: a,
    datasetB: b,
    dataType: "osw",
    countsA: entityTotals(
      rows([
        ["Sidewalk", "10"],
        ["Crossing", "4"],
      ]),
    ),
    countsB: entityTotals(
      rows([
        ["Sidewalk", "10"],
        ["Crossing", "4"],
      ]),
    ),
  });
  assert.equal(result.matches, true);
  assert.deepEqual(result.differingFields.sort(), ["derived_from_dataset_id", "status"]);
  assert.equal(result.lineage.bDerivedFromA, true);
  assert.equal(result.a.viewerAccessAllowed, true);
});

test("a changed version, box or count is reported and breaks the match", () => {
  const a = record("a");
  const b = record(
    "b",
    {},
    {
      version: "2.0",
      dataset_area: {
        ...AREA,
        features: [{ ...AREA.features[0], geometry: { type: "Point", coordinates: [-100, 40] } }],
      },
    },
  );
  const result = compareDatasetRecords({
    idA: "a",
    idB: "b",
    datasetA: a,
    datasetB: b,
    countsA: entityTotals(rows([["Sidewalk", "10"]])),
    countsB: entityTotals(
      rows([
        ["Sidewalk", "12"],
        ["Fence", "1"],
      ]),
    ),
  });
  assert.equal(result.matches, false);
  assert.ok(result.differingFields.includes("version"));
  assert.equal(result.boundingBox.equal, false);
  assert.ok(result.entityCounts.available);
  if (!result.entityCounts.available) return;
  const sidewalk = result.entityCounts.rows.find((row) => row.entityType === "Sidewalk");
  assert.deepEqual([sidewalk?.a, sidewalk?.b, sidewalk?.delta], [10, 12, 2]);
  assert.equal(result.entityCounts.rows.find((row) => row.entityType === "Fence")?.a, null);
});

test("without counts the result says why and still compares the records", () => {
  const result = compareDatasetRecords({
    idA: "a",
    idB: "b",
    datasetA: record("a"),
    datasetB: record("b"),
    countsUnavailable: "Entity totals are only available for OSW datasets.",
  });
  assert.equal(result.entityCounts.available, false);
  assert.match(result.limits, /cannot compare geometry/);
});

function moduleWith(datasets: Record<string, unknown>, metric: (id: string) => unknown) {
  const seen: DatasetSearch[] = [];
  const module = new SemanticIntentModule({
    operations: {
      async searchDatasets(input) {
        seen.push(input);
        const found = datasets[input.tdeiDatasetId ?? ""];
        return found ? [found as Record<string, unknown>] : [];
      },
      async listServices() {
        return [];
      },
      async listProjectGroups() {
        return [];
      },
      async getTagQualityMetric(input) {
        return metric(input.tdeiDatasetId);
      },
    },
    places: {
      async forwardGeocode() {
        return [];
      },
    },
  });
  return { module, seen };
}

test("tdei_compare_datasets is read-only, asks for both ids and never pins a data type", async () => {
  assert.ok(SEMANTIC_READ_ONLY_TOOLS.has("tdei_compare_datasets"));
  const { module, seen } = moduleWith({ a: record("a"), b: record("b", { derived_from_dataset_id: "a" }) }, () =>
    rows([["Sidewalk", "3"]]),
  );
  const asks = await module.compareDatasets({ tdeiDatasetIdA: "a" });
  assert.equal(asks.status, "needs_input");
  const same = await module.compareDatasets({ tdeiDatasetIdA: "a", tdeiDatasetIdB: "a" });
  assert.equal(same.status, "unsupported");
  const result = await module.compareDatasets({ tdeiDatasetIdA: "a", tdeiDatasetIdB: "b" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.matches, true);
  assert.equal(result.data.lineage.bDerivedFromA, true);
  assert.ok(seen.every((search) => search.dataType === undefined && search.status === "All"));
});

test("tdei_compare_datasets keeps the record comparison when the metric fails, and reports unknown ids", async () => {
  const { module } = moduleWith({ a: record("a"), b: record("b") }, () => {
    throw new Error("boom");
  });
  const result = await module.compareDatasets({ tdeiDatasetIdA: "a", tdeiDatasetIdB: "b" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.entityCounts.available, false);
  await assert.rejects(module.compareDatasets({ tdeiDatasetIdA: "a", tdeiDatasetIdB: "missing" }), /not found/);
});
