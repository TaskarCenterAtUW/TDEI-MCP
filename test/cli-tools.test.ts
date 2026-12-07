import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";

import { resolveTarget } from "../src/cli/targets.js";
import { cli } from "./helpers/cli.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

type Entry = { name: string; apiUrl: string };

test("resolveTarget matches mcps.json", () => {
  const servers = (JSON.parse(readFileSync("mcps.json", "utf-8")) as { servers: Entry[] }).servers;
  for (const env of ["dev", "staging", "production"] as const) {
    for (const server of ["core", "workspace"] as const) {
      const target = resolveTarget(env, server, "https://gw.example.com/");
      const entry = servers.find((candidate) => candidate.name === target.name);
      assert.ok(entry, `${target.name} is in mcps.json`);
      assert.equal(target.apiOrigin, new URL(entry.apiUrl).origin);
      assert.equal(target.mcpUrl, `https://gw.example.com/${target.name}/mcp`);
      assert.equal(target.oauthBase, `https://gw.example.com/${target.name}/oauth`);
      assert.equal(target.gatewayOrigin, "https://gw.example.com");
    }
  }
});

test("tools list and describe need no sign-in", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const listed = await cli(["tools", "list", "--env", "dev"], { url: handle.url });
    assert.equal(listed.code, 0, listed.stderr);
    const tools = JSON.parse(listed.stdout) as { name: string; description: string; readOnly: boolean }[];
    assert.equal(tools.find((tool) => tool.name === "tdei_find_datasets")?.readOnly, true);
    assert.equal(tools.find((tool) => tool.name === "tdei_delete_dataset")?.readOnly, false);

    const described = await cli(["tools", "describe", "tdei_find_datasets", "--env", "dev"], { url: handle.url });
    assert.equal(described.code, 0, described.stderr);
    const tool = JSON.parse(described.stdout) as { name: string; inputSchema: { properties: object } };
    assert.equal(tool.name, "tdei_find_datasets");
    assert.ok("tdeiDatasetId" in tool.inputSchema.properties);

    const unknown = await cli(["tools", "describe", "nope", "--env", "dev"], { url: handle.url });
    assert.deepEqual([unknown.code, unknown.stdout], [2, ""]);
  } finally {
    await handle.close();
  }
});

test("bad usage exits 2 with nothing on stdout", async () => {
  for (const argv of [
    ["tools", "list"],
    ["tools", "list", "--env", "prod"],
    ["tools", "list", "--env", "dev", "--nope"],
    ["tools", "list", "--env", "dev"], // no URL
    ["frobnicate", "--env", "dev"],
  ]) {
    const result = await cli(argv);
    assert.deepEqual([result.code, result.stdout], [2, ""], argv.join(" "));
  }
});

test("an unreachable server exits 5", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  await handle.close();
  const result = await cli(["tools", "list", "--env", "dev"], { url: handle.url });
  assert.deepEqual([result.code, result.stdout], [5, ""]);
});

test("the CLI never opens the standalone GET stream a gateway may leave hanging", async () => {
  const sockets = new Set<import("node:net").Socket>();
  let gets = 0;
  const server = createServer((request, response) => {
    if (request.method === "GET") {
      gets += 1; // held open, like the deployed gateway
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      const message = JSON.parse(body) as { id?: number; method: string };
      if (message.id === undefined) return void response.writeHead(202).end();
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } }
          : { tools: [{ name: "tdei_x", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const listed = await cli(["tools", "list", "--env", "dev"], { url: `http://127.0.0.1:${port}` });
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(gets, 0);
    assert.deepEqual(JSON.parse(listed.stdout), [{ name: "tdei_x", description: "", readOnly: true }]);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
