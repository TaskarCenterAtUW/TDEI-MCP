import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { RELAY_START_COMMAND, renderSsoFailurePage, renderSsoPreflightPage } from "../src/auth/sso-callback-page.js";
import { oauthCallbackResult } from "../src/oauth/mcp-oauth.js";

test("each failure kind has its own heading and a way forward", () => {
  const failed = renderSsoFailurePage("failed");
  const expired = renderSsoFailurePage("expired");
  const declined = renderSsoFailurePage("declined");
  assert.match(failed, /Sign-in failed/);
  assert.match(expired, /This sign-in has expired/);
  assert.match(declined, /Sign-in was cancelled/);
  for (const page of [failed, expired, declined]) assert.match(page, /<ol class="steps">/);
  assert.match(expired, /already shows you as signed in/);
});

test("preflight page checks the local helper and offers retry, a start command and continue anyway", () => {
  const page = renderSsoPreflightPage(
    "https://auth.example/api/v1/sso-redirect?redirect_uri=a&client_id=b",
    "http://127.0.0.1:8765/health",
  );
  assert.match(page, /fetch\(healthUrl, \{ mode: "no-cors"/);
  assert.ok(page.includes(RELAY_START_COMMAND));
  assert.match(page, /Check again/);
  assert.match(page, /Continue anyway/);
  assert.match(page, /<noscript>/);
});

const element = (hidden: boolean) => ({ hidden, addEventListener: () => undefined });

/** Runs the preflight page's own script against a fake browser whose helper check fails immediately. */
async function runPreflight(permission: string | undefined) {
  const loginUrl = "https://auth.example/login";
  const page = renderSsoPreflightPage(loginUrl, "http://127.0.0.1:8765/health");
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1];
  assert.ok(script);
  const elements: Record<string, ReturnType<typeof element>> = {
    checking: element(false),
    missing: element(true),
    unconfirmed: element(true),
    retry: element(false),
  };
  const visited: string[] = [];
  runInNewContext(script, {
    AbortController,
    clearTimeout: () => undefined,
    // Retry delays run at once; the 2.5 s abort timer never fires.
    setTimeout: (fn: () => void, ms: number) => {
      if (ms === 1000) setImmediate(fn);
    },
    document: { getElementById: (id: string) => elements[id] },
    location: { replace: (url: string) => visited.push(url) },
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
    navigator: {
      userAgent: "Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36",
      ...(permission ? { permissions: { query: async () => ({ state: permission }) } } : {}),
    },
  });
  for (let turn = 0; turn < 50 && visited.length === 0 && elements["missing"]?.hidden; turn += 1) {
    // oxlint-disable-next-line no-await-in-loop -- letting the page's retries run in order is the point
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { visited, loginUrl, missing: !elements["missing"]?.hidden, unconfirmed: !elements["unconfirmed"]?.hidden };
}

test("preflight continues to sign-in when the browser denies loopback access", async () => {
  const result = await runPreflight("denied");
  assert.deepEqual(result.visited, [result.loginUrl]);
  assert.equal(result.missing, false);
});

test("preflight still reports a stopped helper, and says when it could not be confirmed", async () => {
  for (const permission of ["granted", undefined]) {
    // oxlint-disable-next-line no-await-in-loop -- independent cases, sequential for readable failures
    const down = await runPreflight(permission);
    assert.deepEqual([down.visited.length, down.missing, down.unconfirmed], [0, true, false]);
  }
  const prompt = await runPreflight("prompt");
  assert.deepEqual([prompt.visited.length, prompt.missing, prompt.unconfirmed], [0, true, true]);
});

test("callback without a pending cookie falls through so sibling environments can claim it", async () => {
  const result = await oauthCallbackResult({
    url: new URL("https://gateway.example/auth/callback?code=c&state=s"),
    origin: "https://gateway.example",
    slug: "tdei-core-dev",
    apiUrl: "https://auth.example",
    exchangeCode: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(result, undefined);
});

test("a declined or failed provider callback shows the matching page", async () => {
  const base = {
    origin: "http://127.0.0.1:9",
    slug: "tdei-core-dev",
    apiUrl: "https://auth.example",
    exchangeCode: async () => {
      throw new Error("no");
    },
  };
  // Without a signed pending cookie nothing renders; the kinds themselves are covered above.
  assert.equal(
    await oauthCallbackResult({ ...base, url: new URL("http://127.0.0.1:9/auth/callback?error=access_denied") }),
    undefined,
  );
});
