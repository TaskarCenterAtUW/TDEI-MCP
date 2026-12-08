import { strict as assert } from "node:assert";
import test from "node:test";

import { HttpTdeiOperations } from "../src/adapters/http-tdei-operations.js";
import type { TdeiOperations } from "../src/intents/operations.js";
import { SemanticIntentModule, type PlaceResolver } from "../src/intents/semantic-intent-module.js";

const places: PlaceResolver = {
  async forwardGeocode() {
    return [];
  },
};

function recordingHttp() {
  const urls: string[] = [];
  const adapter = new HttpTdeiOperations("https://api.example.test", async (input, init) => {
    urls.push(new Request(input, init).url);
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return { urls, module: new SemanticIntentModule({ operations: adapter, places }) };
}

test("tdei_find_datasets without dataType sends no data_type parameter (searches osw, flex and pathways)", async () => {
  const { urls, module } = recordingHttp();
  await module.findDatasets({ bbox: [-122.46, 47.48, -122.22, 47.74] }, { accessToken: "t" });
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.ok(!new URL(url).searchParams.has("data_type"), `data_type must be omitted: ${url}`);
  }
  await module.findDatasets({ bbox: [-122.46, 47.48, -122.22, 47.74], dataType: "flex" }, { accessToken: "t" });
  assert.equal(new URL(urls[urls.length - 1]!).searchParams.get("data_type"), "flex");
});

test("tdei_find_datasets passes data_viewer_allowed and include_my_groups through", async () => {
  const { urls, module } = recordingHttp();
  await module.findDatasets(
    { bbox: [-122.46, 47.48, -122.22, 47.74], dataViewerAllowed: true, includeMyGroups: false },
    { accessToken: "t" },
  );
  const params = new URL(urls[0]!).searchParams;
  assert.equal(params.get("data_viewer_allowed"), "true");
  assert.equal(params.get("include_my_groups"), "false");
  await module.findDatasets({ bbox: [-122.46, 47.48, -122.22, 47.74] }, { accessToken: "t" });
  const plain = new URL(urls[urls.length - 1]!).searchParams;
  assert.ok(!plain.has("data_viewer_allowed") && !plain.has("include_my_groups"));
});

function moduleWith(dataset: Record<string, unknown>, pmTiles: () => Promise<string>) {
  const operations: TdeiOperations = {
    async searchDatasets() {
      return [dataset];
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
    getPmTilesUrl: pmTiles,
  };
  return new SemanticIntentModule({ operations, places });
}

test("tdei_get_dataset_details returns the viewer flag", async () => {
  for (const [flag, allowed] of [
    [true, true],
    [false, false],
    [undefined, null],
  ] as const) {
    const module = moduleWith(
      { tdei_dataset_id: "d1", project_group: flag === undefined ? {} : { dataset_viewer_allowed: flag } },
      async () => "x",
    );
    const result = await module.getDatasetDetails({ tdeiDatasetId: "d1" });
    assert.equal(result.status, "complete");
    if (result.status !== "complete") return;
    assert.equal(result.data.viewerAccess.allowed, allowed);
  }
});

test("tdei_get_pm_tiles_url explains a 403 instead of failing", async () => {
  const forbidden = Object.assign(new Error("Forbidden"), { status: 403 });
  const module = moduleWith({}, async () => {
    throw forbidden;
  });
  const result = await module.getPmTilesUrl({ tdeiDatasetId: "d1" });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.data.pmTilesUrl, null);
  assert.equal(result.data.viewerAccess, "not_allowed");
  assert.match(result.data.message ?? "", /tdei_set_viewer_access/);
});

test("tdei_get_pm_tiles_url rethrows other failures and returns the URL when allowed", async () => {
  const broken = Object.assign(new Error("boom"), { status: 500 });
  await assert.rejects(
    moduleWith({}, async () => {
      throw broken;
    }).getPmTilesUrl({ tdeiDatasetId: "d1" }),
    /boom/,
  );
  const ok = await moduleWith({}, async () => "https://tiles.example/x.pmtiles").getPmTilesUrl({ tdeiDatasetId: "d1" });
  assert.equal(ok.status, "complete");
  if (ok.status === "complete") assert.equal(ok.data.pmTilesUrl, "https://tiles.example/x.pmtiles");
});
