import { randomBytes } from "node:crypto";
import { strict as assert } from "node:assert";
import test from "node:test";

import { codeChallengeS256, dispatchOAuth, oauthEndpoints, sealAuthorizationCode } from "../src/oauth/mcp-oauth.js";

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${enc({ alg: "none" })}.${enc(claims)}.sig`;
const REDIRECT = "http://127.0.0.1:9/callback";

function exchange(opts: {
  grant: "authorization_code" | "refresh_token";
  accessToken?: string;
  verifierOverride?: string;
  code?: string;
  verifier?: string;
  onLogin: (email: string) => void;
}) {
  const verifier = opts.verifier ?? randomBytes(32).toString("base64url");
  const code =
    opts.code ??
    sealAuthorizationCode(
      { access_token: opts.accessToken ?? jwt({ sub: "u", email: "Alice@X.com" }), expires_in: 600 },
      REDIRECT,
      codeChallengeS256(verifier),
    );
  const body =
    opts.grant === "authorization_code"
      ? new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: opts.verifierOverride ?? verifier,
          redirect_uri: REDIRECT,
        }).toString()
      : new URLSearchParams({ grant_type: "refresh_token", refresh_token: "r" }).toString();
  return {
    code,
    verifier,
    run: () =>
      dispatchOAuth({
        method: "POST",
        url: new URL(oauthEndpoints("https://gateway.example", "tdei-core-dev", "/mcp").token),
        origin: "https://gateway.example",
        slug: "tdei-core-dev",
        mcpPath: "/mcp",
        apiUrl: "https://api-dev.tdei.us",
        body,
        exchangeCode: async () => {
          throw new Error("unused");
        },
        refreshToken: async () => ({ access_token: jwt({ sub: "u", email: "alice@x.com" }), expires_in: 600 }),
        onLogin: opts.onLogin,
      }),
  };
}

test("a successful authorization_code exchange records one login with the lower-cased email", async () => {
  const seen: string[] = [];
  const result = await exchange({ grant: "authorization_code", onLogin: (e) => seen.push(e) }).run();
  assert.equal(result?.status, 200);
  assert.deepEqual(seen, ["alice@x.com"]);
});

test("a refresh-token grant is not a login", async () => {
  const seen: string[] = [];
  const result = await exchange({ grant: "refresh_token", onLogin: (e) => seen.push(e) }).run();
  assert.equal(result?.status, 200);
  assert.deepEqual(seen, []);
});

test("a failed exchange (wrong verifier) records nothing", async () => {
  const seen: string[] = [];
  const result = await exchange({
    grant: "authorization_code",
    verifierOverride: "wrong",
    onLogin: (e) => seen.push(e),
  }).run();
  assert.equal(result?.status, 400);
  assert.deepEqual(seen, []);
});

test("a token without an email claim records nothing but still succeeds", async () => {
  const seen: string[] = [];
  const result = await exchange({
    grant: "authorization_code",
    accessToken: jwt({ sub: "u" }),
    onLogin: (e) => seen.push(e),
  }).run();
  assert.equal(result?.status, 200);
  assert.deepEqual(seen, []);
});

test("redeeming the same code twice records one login", async () => {
  const seen: string[] = [];
  const first = exchange({ grant: "authorization_code", onLogin: (e) => seen.push(e) });
  assert.equal((await first.run())?.status, 200);
  const replay = exchange({
    grant: "authorization_code",
    code: first.code,
    verifier: first.verifier,
    onLogin: (e) => seen.push(e),
  });
  assert.equal((await replay.run())?.status, 400);
  assert.deepEqual(seen, ["alice@x.com"]);
});
