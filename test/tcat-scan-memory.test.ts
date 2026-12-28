import assert from "node:assert/strict";
import test from "node:test";

import { SemanticIntentModule } from "../src/intents/semantic-intent-module.js";

type Row = Record<string, unknown>;

/** 4,000 records, 4 versions per name, each with about 40 KB of metadata the tools never read. */
const TOTAL = 4000;
const VERSIONS = 4;

function record(index: number): Row {
  return {
    tdei_dataset_id: `id-${index}`,
    status: "Publish",
    tdei_service_id: "svc-1",
    uploaded_timestamp: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
    metadata: {
      dataset_detail: {
        name: `Dataset_${Math.floor(index / VERSIONS)}`,
        version: `1.${index % VERSIONS}`,
        custom_metadata: { tcat_quality_report_code: `code-${index}`, unused: "kept only on request" },
      },
      // Built per record so the strings are not shared between records.
      dataset_area: { note: Buffer.alloc(40_000, `${index};`).toString("latin1") },
    },
  };
}

function harness() {
  const module = new SemanticIntentModule({
    operations: {
      async searchDatasets(input) {
        const start = (input.page! - 1) * input.pageSize!;
        const length = Math.max(0, Math.min(input.pageSize!, TOTAL - start));
        return Array.from({ length }, (_, offset) => record(start + offset));
      },
      async listServices() {
        return [];
      },
      async listProjectGroups() {
        return [{ tdei_project_group_id: "g1", project_group_name: "Large group" }];
      },
      async listJobs() {
        return [];
      },
    },
    places: { forwardGeocode: async () => [] },
  });
  return module;
}

// 4,000 records at 40 KB are about 160 MB, so retaining full records cannot fit under a 96 MB heap.
test("tcat QA/QC inventory keeps only the latest, trimmed records while scanning a large group", async () => {
  const result = await harness().getTcatQaReports({ projectGroupId: "g1", limit: 5 }, { accessToken: "token" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.scan.datasetsScanned, TOTAL);
  assert.equal(result.data.scan.uniqueDatasetNames, TOTAL / VERSIONS);
  assert.equal(result.data.summary.versionsSuperseded, TOTAL - TOTAL / VERSIONS);
  assert.equal(result.data.rows[0]?.version, "1.3");
  assert.equal(result.data.rows[0]?.reportCode, "code-3");
});

test("tcat QA/QC inventory returns all custom metadata when asked for it", async () => {
  const result = await harness().getTcatQaReports(
    { projectGroupId: "g1", limit: 1, includeCustomMetadata: true },
    { accessToken: "token" },
  );
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.rows[0]?.customMetadata?.unused, "kept only on request");
});

test("project-group dataset listing keeps only the latest, trimmed records while scanning a large group", async () => {
  const result = await harness().findDatasets({ projectGroupId: "g1", limit: 5 }, { accessToken: "token" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.scan?.datasetsScanned, TOTAL);
  assert.equal(result.data.scan?.uniqueDatasetNames, TOTAL / VERSIONS);
  assert.equal(result.data.matches.length, 5);
  const first = result.data.matches[0]?.dataset as Row | undefined;
  assert.equal(first?.tdei_dataset_id, "id-3");
  assert.equal(
    (first?.metadata as { dataset_detail?: { version?: string } } | undefined)?.dataset_detail?.version,
    "1.3",
  );
  assert.equal((first?.metadata as { dataset_area?: unknown } | undefined)?.dataset_area, undefined);
  assert.match(result.data.table, /Dataset_0/);
  assert.match(result.data.table, /id-3/);
});

test("exact dataset-id lookup still returns the full dataset record", async () => {
  const bulky = record(0);
  const module = new SemanticIntentModule({
    operations: {
      async searchDatasets() {
        return [bulky];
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
    places: { forwardGeocode: async () => [] },
  });
  const result = await module.getDatasetDetails({ tdeiDatasetId: "id-0" }, { accessToken: "token" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  const dataset = result.data.matches[0]?.dataset as Row | undefined;
  assert.equal(
    (dataset?.metadata as { dataset_area?: { note?: string } } | undefined)?.dataset_area?.note?.length,
    40_000,
  );
});
