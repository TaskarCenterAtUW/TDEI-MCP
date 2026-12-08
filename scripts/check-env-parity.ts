/**
 * Fails when the dev, stage and prod OpenAPI specs of a backend differ in a way that is not listed in
 * docs/env-parity/allowed-differences.json. Needs network access (it downloads the specs named in mcps.json),
 * so it is not part of the offline precommit gate: run it with `pnpm check:env-parity`, and in CI/deploy checks.
 */
import { readFileSync } from "node:fs";

import { checkParity, findDrift, type AllowedDifference, type EnvironmentName } from "../src/tdei-shared/env-parity.js";

interface ServerEntry {
  name: string;
  profile?: string;
  specUrl?: string;
  userSpecUrl?: string;
}

const config = JSON.parse(readFileSync(new URL("../mcps.json", import.meta.url), "utf8")) as { servers: ServerEntry[] };
const allowed = (
  JSON.parse(readFileSync(new URL("../docs/env-parity/allowed-differences.json", import.meta.url), "utf8")) as {
    differences: AllowedDifference[];
  }
).differences;

function environmentOf(name: string): EnvironmentName | undefined {
  if (name.endsWith("-dev")) return "dev";
  if (name.endsWith("-stage") || name.endsWith("-staging")) return "stage";
  if (name.endsWith("-prod") || name.endsWith("-production")) return "prod";
  return undefined;
}

async function load(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

const backends: Array<{ backend: string; urls: (server: ServerEntry) => string | undefined; servers: ServerEntry[] }> =
  [
    {
      backend: "core",
      urls: (server) => server.specUrl,
      servers: config.servers.filter((server) => server.profile !== "workspace"),
    },
    {
      backend: "portal",
      urls: (server) => server.userSpecUrl,
      servers: config.servers.filter((server) => server.profile !== "workspace"),
    },
    {
      backend: "workspace",
      urls: (server) => server.specUrl,
      servers: config.servers.filter((server) => server.profile === "workspace"),
    },
  ];

let failed = false;
for (const { backend, urls, servers } of backends) {
  const specs: Partial<Record<EnvironmentName, Record<string, unknown>>> = {};
  for (const server of servers) {
    const environment = environmentOf(server.name);
    const url = urls(server);
    if (!environment || !url) continue;
    // oxlint-disable-next-line no-await-in-loop -- a handful of sequential downloads keeps the log readable
    specs[environment] = await load(url);
  }
  const report = checkParity(backend, findDrift(specs), allowed);
  const label = `${backend} (${Object.keys(specs).join("/")})`;
  if (report.unexpected.length === 0 && report.stale.length === 0) {
    console.log(`ok   ${label}: no unexpected drift`);
    continue;
  }
  failed = true;
  for (const finding of report.unexpected) {
    console.log(
      `DRIFT ${label}: ${finding.operation} exists in ${finding.presentIn.join(",")} but not in ${finding.missingIn.join(",")}`,
    );
  }
  for (const entry of report.stale) {
    console.log(
      `STALE ${label}: allowed difference no longer matches: ${entry.operation} (${entry.presentIn.join(",")})`,
    );
  }
}
if (failed) {
  console.error(
    "Environment parity check failed. Fix the backend, or record the difference in docs/env-parity/allowed-differences.json.",
  );
  process.exit(1);
}
