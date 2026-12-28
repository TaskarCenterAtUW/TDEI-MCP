import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import {
  captureConsole,
  createLogApiServer,
  createLogStore,
  createNginxLogReceiver,
  logApiKey,
  redact,
} from "../src/log-api.js";

const DUMMY = "a".repeat(32);

test("the key must be exactly 32 hex characters", () => {
  assert.equal(logApiKey({ TDEI_LOG_API_KEY: DUMMY }), DUMMY);
  assert.equal(logApiKey({}), null);
  assert.equal(logApiKey({ TDEI_LOG_API_KEY: "" }), null);
  assert.equal(logApiKey({ TDEI_LOG_API_KEY: DUMMY.slice(1) }), null);
  assert.equal(logApiKey({ TDEI_LOG_API_KEY: "z".repeat(32) }), null);
});

test("credentials and emails are redacted, exit codes are kept", () => {
  const jwt = "eyJhbGciOi.eyJzdWIiOi.c2ln";
  const out = redact(`Bearer abc.def ${jwt} /cb?code=XYZ&state=S1 password=hunter2 a.b@example.com`);
  for (const secret of ["abc.def", jwt, "XYZ", "S1", "hunter2", "a.b@example.com"]) {
    assert.ok(!out.includes(secret), secret);
  }
  assert.equal(redact("exited (code=137 signal=null)"), "exited (code=137 signal=null)");
});

test("the store keeps the newest lines and filters them", () => {
  const store = createLogStore(2);
  store.add("first\nsecond 504\nthird\n");
  assert.equal(store.read().length, 2);
  assert.match(store.read({ contains: "504" })[0]!, /second 504$/);
  assert.match(store.read({ lines: 1 })[0]!, /third$/);
  assert.deepEqual(store.read({ since: "9999" }), []);
});

test("captured console output is stored until capture is undone", () => {
  const store = createLogStore();
  const original = console.log;
  console.log = () => {};
  try {
    const undo = captureConsole(store);
    console.log("[child] hello %d", 5);
    undo();
    console.log("after");
  } finally {
    console.log = original;
  }
  assert.equal(store.read().length, 1);
  assert.match(store.read()[0]!, /\[child\] hello 5$/);
});

test("GET /logs needs the key", async () => {
  const store = createLogStore();
  store.add("gateway line");
  const server = createLogApiServer(store, DUMMY);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/logs`)).status, 401);
    assert.equal((await fetch(`${base}/logs`, { headers: { "x-api-key": "f".repeat(32) } })).status, 401);
    assert.equal((await fetch(`${base}/logs?key=${DUMMY}`)).status, 401);
    assert.equal((await fetch(`${base}/logs`, { method: "POST", headers: { "x-api-key": DUMMY } })).status, 405);
    assert.equal((await fetch(`${base}/other`)).status, 404);
    const ok = await fetch(`${base}/logs?lines=10`, { headers: { "x-api-key": DUMMY } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.match(await ok.text(), /gateway line\n$/);
  } finally {
    server.close();
  }
});

test("nginx syslog messages are stored without the syslog header", async () => {
  const store = createLogStore();
  const receiver = createNginxLogReceiver(store);
  receiver.bind(0, "127.0.0.1");
  await once(receiver, "listening");
  const sender = createSocket("udp4");
  const received = once(receiver, "message");
  sender.send(
    '<187>Dec  8 12:00:00 nginx: 2026/12/08 12:00:00 [error] upstream timed out, request: "GET /auth/callback?code=abc"',
    receiver.address().port,
    "127.0.0.1",
  );
  try {
    await received;
    assert.match(store.read()[0]!, / \[nginx\] 2026\/12\/08 12:00:00 \[error\] upstream timed out/);
    assert.ok(!store.read()[0]!.includes("code=abc"));
  } finally {
    sender.close();
    receiver.close();
  }
});
