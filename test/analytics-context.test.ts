import { strict as assert } from "node:assert";
import test from "node:test";
import {
  currentAnalyticsContext,
  normalizeClient,
  runWithAnalyticsContext,
  setAnalyticsEmail,
} from "../src/analytics/context.js";

test("clientInfo names map to client slugs", () => {
  const cases: Array<[string, string]> = [
    ["claude-ai", "claude-desktop"],
    ["claude-code", "claude-code"],
    ["codex-mcp-client", "codex-cli"],
    ["Codex Desktop", "codex-desktop"],
    ["opencode", "opencode"],
    ["cursor-vscode", "cursor"],
    ["Visual Studio Code", "vscode"],
  ];
  for (const [clientInfoName, expected] of cases) {
    assert.equal(normalizeClient({ clientInfoName }), expected, clientInfoName);
  }
});

test("clientInfo wins over the header, and the header wins over User-Agent", () => {
  assert.equal(normalizeClient({ clientInfoName: "opencode", headerClient: "cursor", userAgent: "codex" }), "opencode");
  assert.equal(normalizeClient({ headerClient: "cursor", userAgent: "codex-cli/1.0" }), "cursor");
  assert.equal(normalizeClient({ userAgent: "codex-cli/1.0" }), "codex-cli");
});

test("an unrecognised clientInfo falls through to the next source", () => {
  assert.equal(normalizeClient({ clientInfoName: "mystery", userAgent: "claude-code/2.0" }), "claude-code");
});

test("garbage and empty input is other", () => {
  assert.equal(normalizeClient({}), "other");
  assert.equal(normalizeClient({ clientInfoName: "zzz", headerClient: "", userAgent: "curl/8" }), "other");
});

test("setAnalyticsEmail is visible to nested async code inside the context", async () => {
  await runWithAnalyticsContext({ env: "dev", profile: "core", client: "other" }, async () => {
    setAnalyticsEmail("A@x.com");
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(currentAnalyticsContext()?.email, "A@x.com");
  });
});

test("outside a context there is nothing, and setAnalyticsEmail is a no-op", () => {
  assert.equal(currentAnalyticsContext(), undefined);
  setAnalyticsEmail("a@x.com");
  assert.equal(currentAnalyticsContext(), undefined);
});
