import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { BinaryTdeiDownloads, buildClientDownloadCurl } from "../src/adapters/binary-tdei-downloads.js";
import { DirectMultipartTdeiMutations } from "../src/adapters/direct-multipart-tdei-mutations.js";
import { getConfig } from "../src/config.js";
import { parseCurlCommand, TransferRefused } from "../src/cli/curl-command.js";
import { resolveTarget } from "../src/cli/targets.js";
import { runTransfer, type SpawnLike } from "../src/cli/transfer.js";
import { cli } from "./helpers/cli.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

const API = "https://api-dev.tdei.us";
const rules = (args: unknown) => ({ apiOrigin: API, args, home: "/home/u", cwd: "/work" });
const mutations = new DirectMultipartTdeiMutations({ baseUrl: API, tokenProvider: async () => "server-token" });
const asset = (path: string) => ({ kind: "local_path" as const, path });
const DOWNLOAD = (path: string, url = `${API}/api/v1/osw/abc`) => buildClientDownloadCurl(url, "t", path);

type Spawned = { command: string; args: string[]; options: Record<string, unknown>; stdin: string; header: string };
function fakeSpawn(calls: Spawned[], exit = 0, output = "\nHTTP_STATUS:200\n"): SpawnLike {
  return ((command: string, args: string[], options: Record<string, unknown>) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const headerFile = args.find((arg) => arg.startsWith("@"))?.slice(1) ?? "";
    const header = headerFile ? readFileSync(headerFile, "utf-8") : "";
    const record = { command, args, options, stdin: "", header };
    const target = args.indexOf("-o");
    if (target !== -1) writeFileSync(args[target + 1] as string, exit === 0 ? "ZIP" : "error body");
    calls.push(record);
    child.stdin.on("data", (chunk) => (record.stdin += String(chunk)));
    setImmediate(() => {
      child.stdout.end(output);
      child.stderr.end();
      child.stdout.on("end", () => child.emit("close", exit));
    });
    return child;
  }) as unknown as SpawnLike;
}

test("downloads from the real builders parse, including bare and $HOME paths", async () => {
  const quoted = parseCurlCommand(DOWNLOAD("$HOME/Downloads/my file.zip"), rules({}));
  assert.equal(quoted.outputPath, "/home/u/Downloads/my file.zip");
  const chosen = parseCurlCommand(DOWNLOAD("/data/out/a.zip"), rules({ outputDir: "/data/out" }));
  assert.equal(chosen.outputPath, "/data/out/a.zip");
  const raw = await new BinaryTdeiDownloads({ baseUrl: API }).download(
    "getOswFile",
    { tdei_dataset_id: "abc" },
    { accessToken: "t" },
  );
  assert.equal(parseCurlCommand(raw.curlCommand, rules({})).outputPath, "/work/getOswFile-abc.zip");
});

test("validate and upload parse, with metadata reaching stdin byte for byte", async () => {
  const path = "/data/my set.zip";
  const validate = await mutations.validateDataset({ dataType: "osw", asset: asset(path) } as never, {});
  assert.deepEqual(parseCurlCommand(validate.curlCommand, rules({ asset: asset(path) })).uploads, [
    { field: "dataset", path },
  ]);
  const metadata = { a: "it's | $(touch x) `y`" };
  const input = {
    dataType: "osw",
    asset: asset(path),
    changeset: asset("/data/changes.zip"),
    projectGroupId: "pg",
    serviceId: "svc",
    metadata,
  };
  const upload = await mutations.uploadDataset(input as never, {});
  const plan = parseCurlCommand(upload.curlCommand, rules(input));
  assert.deepEqual(plan.uploads, [
    { field: "dataset", path },
    { field: "changeset", path: "/data/changes.zip" },
  ]);
  assert.deepEqual(JSON.parse(plan.metadata ?? ""), metadata);

  const calls: Spawned[] = [];
  const outcome = await runTransfer(plan, "cli-token", fakeSpawn(calls));
  assert.equal(outcome.httpStatus, 200);
  const [call] = calls;
  assert.equal(call?.command, "curl");
  assert.ok(!call?.options["shell"]);
  assert.equal(call?.args[0], "-q");
  assert.ok(call?.args.includes("--globoff"));
  assert.match(call?.header ?? "", /^Authorization: Bearer cli-token/);
  assert.doesNotMatch(call?.args.join(" ") ?? "", /server-token|cli-token/, "no token in the process list");
  assert.ok(!existsSync(call?.args.find((arg) => arg.startsWith("@"))?.slice(1) ?? ""), "header file removed");
  assert.equal(call?.args[call.args.indexOf("--proto") + 1], "=https");
  assert.equal(call?.args[call.args.indexOf("--proto-redir") + 1], "=https");
  assert.equal(call?.stdin, plan.metadata);
});

test("anything the builders do not emit is refused", async () => {
  const good = DOWNLOAD("$HOME/Downloads/a.zip");
  const upload = (await mutations.validateDataset({ dataType: "osw", asset: asset("/data/a.zip") } as never, {}))
    .curlCommand;
  const uploadArgs = { asset: asset("/data/a.zip") };
  const refused: [string, unknown][] = [
    [DOWNLOAD("$HOME/Downloads/a.zip", "https://evil.example.com/api/v1/osw/abc"), {}],
    [DOWNLOAD("$HOME/Downloads/a.zip", "http://api-dev.tdei.us/api/v1/osw/abc"), {}],
    [DOWNLOAD("$HOME/Downloads/a.zip", `${API}/admin`), {}],
    [`${good} -K /tmp/x`, {}],
    [`${upload} -o /tmp/x`, uploadArgs],
    [`${upload} --upload-file /etc/passwd`, uploadArgs],
    [good.replace("%{http_code}", "%{url}"), {}],
    [good.replace("Authorization: Bearer", "X-Other: Bearer"), {}],
    [`${good} ; rm -rf x`, {}],
    [`${good} && id`, {}],
    [`printf '%s' '{}' | ${upload} | sh`, uploadArgs],
    [upload, {}],
    [DOWNLOAD("/etc/a.zip"), {}],
    [DOWNLOAD("$HOME/Downloads/../.zshrc"), {}],
    [DOWNLOAD("$HOME/Downloads/a;b.zip"), {}],
    [DOWNLOAD("$HOME/Downloads/a,b.zip"), {}],
    ["rm -rf /", {}],
  ];
  for (const [command, args] of refused) {
    assert.throws(() => parseCurlCommand(command, rules(args)), TransferRefused, command);
  }
});

test("tdei call runs the transfer and hides the command and token", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/v1/project-groups") return Response.json([]);
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const run = (exit: number, calls: Spawned[]) =>
    cli(
      [
        "call",
        "tdei_validate_dataset",
        "--env",
        "dev",
        "--yes",
        "--args",
        JSON.stringify({ dataType: "osw", asset: asset("/data/a.zip") }),
      ],
      {
        url: handle.url,
        env: { TDEI_TOKEN: "cli-token-value" },
        deps: {
          spawn: fakeSpawn(calls, exit),
          resolveTarget: (env, server, base) => ({
            ...resolveTarget(env, server, base),
            mcpUrl: `${base}/mcp`,
            apiOrigin: new URL(getConfig().apiUrl).origin,
          }),
        },
      },
    );
  try {
    const calls: Spawned[] = [];
    const ok = await run(0, calls);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(ok.stdout + ok.stderr, /cli-token-value|curlCommand|instruction/);
    assert.match(ok.stdout, /"httpStatus": 200/);
    const failed = await run(22, []);
    assert.equal(failed.code, 6, failed.stdout + failed.stderr);
  } finally {
    await handle.close();
    globalThis.fetch = originalFetch;
  }
});

test("a bare download name must be a visible .zip file", () => {
  for (const name of [".zshrc", "package.json", ".hidden.zip", "$HOME/Downloads/.zshrc"]) {
    assert.throws(() => parseCurlCommand(DOWNLOAD(name), rules({})), TransferRefused, name);
  }
});

test("a failed download leaves an existing file untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdei-dl-"));
  const path = join(dir, "a.zip");
  writeFileSync(path, "good");
  const plan = parseCurlCommand(DOWNLOAD(path), rules({ outputDir: dir }));
  const failed = await runTransfer(plan, "t", fakeSpawn([], 22));
  assert.deepEqual([failed.ok, failed.body, readFileSync(path, "utf-8")], [false, "error body", "good"]);
  const done = await runTransfer(plan, "t", fakeSpawn([]));
  assert.deepEqual([done.ok, done.path, readFileSync(path, "utf-8")], [true, path, "ZIP"]);
  assert.ok(statSync(path).isFile());
});
