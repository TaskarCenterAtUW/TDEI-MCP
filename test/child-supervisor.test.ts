import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { superviseChildren } from "../src/child-supervisor.js";

const fakeChild = () => new EventEmitter() as unknown as ChildProcess;

function harness(options: { closing?: boolean; maxRestarts?: number } = {}) {
  const children = new Map([
    ["a", fakeChild()],
    ["b", fakeChild()],
  ]);
  const restarted: string[] = [];
  const gaveUp: string[] = [];
  superviseChildren(children, {
    restart: (name) => {
      restarted.push(name);
      return fakeChild();
    },
    isClosing: () => options.closing ?? false,
    onGiveUp: (name) => gaveUp.push(name),
    maxRestarts: options.maxRestarts ?? 2,
    delayMs: 0,
  });
  const crash = async (name: string) => {
    children.get(name)!.emit("exit", 134, null);
    await sleep(5);
  };
  return { children, restarted, gaveUp, crash };
}

test("only the child that exited is restarted", async () => {
  const h = harness();
  const untouched = h.children.get("b");
  await h.crash("a");
  assert.deepEqual(h.restarted, ["a"]);
  assert.equal(h.children.get("b"), untouched);
  assert.deepEqual(h.gaveUp, []);
});

test("a child that keeps exiting is given up on", async () => {
  const h = harness({ maxRestarts: 2 });
  await h.crash("a");
  await h.crash("a");
  await h.crash("a");
  assert.equal(h.restarted.length, 2);
  assert.deepEqual(h.gaveUp, ["a"]);
});

test("exits during shutdown are ignored", async () => {
  const h = harness({ closing: true });
  await h.crash("a");
  assert.deepEqual(h.restarted, []);
});
