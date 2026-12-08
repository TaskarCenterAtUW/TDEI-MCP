import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

import { checkParity, findDrift, operationKeys, type AllowedDifference } from "../src/tdei-shared/env-parity.js";
import { pendingFeaturesNote } from "../src/tdei-workspace/pending-features.js";

const spec = (...ops: string[]) => ({
  paths: Object.fromEntries(
    ops.map((op) => {
      const [method, path] = op.split(" ") as [string, string];
      return [path, { [method.toLowerCase()]: {}, parameters: [] }];
    }),
  ),
});

test("operationKeys lists METHOD path pairs and ignores non-operation keys", () => {
  assert.deepEqual([...operationKeys(spec("GET /a", "POST /b"))].sort(), ["GET /a", "POST /b"]);
});

test("findDrift reports operations missing from some environments", () => {
  const findings = findDrift({
    dev: spec("GET /a", "GET /extra"),
    stage: spec("GET /a"),
    prod: spec("GET /a"),
  });
  assert.deepEqual(findings, [{ operation: "GET /extra", presentIn: ["dev"], missingIn: ["stage", "prod"] }]);
  assert.deepEqual(findDrift({ dev: spec("GET /a"), prod: spec("GET /a") }), []);
});

test("an unlisted difference fails; a listed one passes; a stale entry is reported", () => {
  const findings = findDrift({ dev: spec("GET /a", "GET /x"), stage: spec("GET /a"), prod: spec("GET /a") });
  const allowed: AllowedDifference[] = [
    { backend: "workspace", operation: "GET /x", presentIn: ["dev"], reason: "testing" },
    { backend: "workspace", operation: "GET /gone", presentIn: ["dev"], reason: "was deployed" },
    { backend: "core", operation: "GET /x", presentIn: ["dev"], reason: "other backend" },
  ];
  assert.equal(checkParity("workspace", findings, allowed).unexpected.length, 0);
  assert.deepEqual(
    checkParity("workspace", findings, allowed).stale.map((entry) => entry.operation),
    ["GET /gone"],
  );
  // Same operation, different backend: not covered by the workspace entry.
  assert.equal(checkParity("portal", findings, allowed).unexpected.length, 1);
  // Present in a different set of environments than allowed: still a failure.
  const wider = findDrift({ dev: spec("GET /x"), stage: spec("GET /x"), prod: spec() });
  assert.equal(checkParity("workspace", wider, allowed).unexpected.length, 1);
});

test("the allowed-differences file is well formed and the pending-feature note matches it", () => {
  const file = JSON.parse(
    readFileSync(new URL("../docs/env-parity/allowed-differences.json", import.meta.url), "utf8"),
  ) as {
    differences: AllowedDifference[];
  };
  assert.ok(file.differences.length > 0);
  for (const entry of file.differences) {
    assert.match(entry.operation, /^(GET|POST|PUT|PATCH|DELETE) \//);
    assert.ok(entry.reason.length > 10, entry.operation);
    assert.ok(entry.presentIn.length > 0 && entry.presentIn.length < 3, entry.operation);
  }
  // Every workspace tool that is dev-only must be explained to the model on stage/prod.
  for (const entry of file.differences.filter((item) => item.backend === "workspace")) {
    assert.ok(entry.tool);
    assert.match(pendingFeaturesNote("prod"), new RegExp(entry.tool!));
  }
});
