import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { buildTcatClientScanCommand, type TcatClientScanConfig } from "../src/intents/tcat-client-scan.js";

const run = promisify(exec);

function row(name: string, version: string, report = false) {
  return {
    tdei_dataset_id: `${name}-${version}`,
    tdei_service_id: "svc",
    status: "Pre-Release",
    uploaded_timestamp: "2026-12-01T00:00:00Z",
    metadata: {
      dataset_detail: {
        name,
        version,
        custom_metadata: report ? { tcat_quality_report_url_pdf: "https://example.test/r.pdf" } : {},
      },
    },
  };
}

const base = {
  projectGroupId: "g1",
  dataType: "osw",
  status: "All",
  latestPerName: true,
  reportFilter: "missing_reports",
} as const;

test(
  "the client command pages the API, keeps the latest version and writes the CSV",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const pages = [
      [row("b,city", "1.9"), ...Array.from({ length: 49 }, (_, i) => row(`z${i}`, "1", true))],
      [row("b,city", "1.10"), row("a", "1"), row("fixed", "1"), row("fixed", "2", true)],
    ];
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      seen.push(`${url.searchParams.get("page_no")} ${request.headers.authorization}`);
      response.end(JSON.stringify(pages[Number(url.searchParams.get("page_no")) - 1] ?? []));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const directory = await mkdtemp(join(tmpdir(), "tcat-scan-"));
    try {
      const outputPath = join(directory, "out.csv");
      const config: TcatClientScanConfig = {
        ...base,
        apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        outputPath,
      };
      const { stdout } = await run(buildTcatClientScanCommand(config, "tok.en"), { shell: "/bin/bash" });
      assert.match(stdout, /2 matched; wrote 2 rows/);
      assert.deepEqual(seen, ["1 Bearer tok.en", "2 Bearer tok.en"]);
      assert.equal(
        await readFile(outputPath, "utf8"),
        "name,version,tdei_dataset_id,status,uploaded\n" +
          "a,1,a-1,Pre-Release,2026-12-01T00:00:00Z\n" +
          '"b,city",1.10,"b,city-1.10",Pre-Release,2026-12-01T00:00:00Z\n',
      );
    } finally {
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a token that could break shell quoting is not inlined", () => {
  const command = buildTcatClientScanCommand(
    { ...base, apiUrl: "https://api.example.test", outputPath: "out.csv" },
    "a'; rm -rf /; '",
  );
  assert.ok(command.startsWith('TDEI_TOKEN="$TDEI_TOKEN" node '));
  assert.ok(!command.includes("rm -rf"));
});
