import { strict as assert } from "node:assert";
import test from "node:test";
import {
  adminCallbackResult,
  adminLoginStart,
  readAdminSession,
  resolveAdminEmail,
  signAdminSession,
} from "../src/analytics/admin-auth.js";

const SECRET = "s".repeat(40);
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${enc({ alg: "none" })}.${enc(claims)}.sig`;
const cookieOf = (setCookie: string | undefined) => (setCookie ?? "").split(";")[0] ?? "";

test("a pending sign-in cookie is not a session", () => {
  const start = adminLoginStart({
    apiUrl: "https://api-dev.tdei.us",
    secret: SECRET,
    secure: false,
    adminPath: "/admin",
  });
  assert.equal(readAdminSession(cookieOf(start.headers["Set-Cookie"]), SECRET), undefined);
});

test("a signed admin session reads back the lower-cased email", () => {
  const cookie = signAdminSession("A@X.com", SECRET, 1000);
  assert.equal(readAdminSession(cookieOf(cookie), SECRET, 2000), "a@x.com");
});

test("a tampered, expired or differently signed session is rejected", () => {
  const cookie = cookieOf(signAdminSession("a@x.com", SECRET, 1000));
  assert.equal(readAdminSession(cookie.replace("tdei_admin=", "tdei_admin=x"), SECRET, 2000), undefined);
  assert.equal(readAdminSession(cookie, "t".repeat(40), 2000), undefined);
  assert.equal(readAdminSession(cookie, SECRET, 1000 + 9 * 60 * 60 * 1000), undefined);
  assert.equal(readAdminSession(undefined, SECRET, 2000), undefined);
  assert.equal(readAdminSession("other=1", SECRET, 2000), undefined);
});

test("admin sign-in start serves the SSO preflight page and a pending cookie", () => {
  const res = adminLoginStart({ apiUrl: "https://api-dev.tdei.us", secret: SECRET, secure: true, adminPath: "/admin" });
  assert.equal(res.status, 200);
  assert.match(res.headers["Set-Cookie"] ?? "", /tdei_admin=.*HttpOnly.*Secure/);
  assert.match(res.body, /sso-redirect/);
});

test("the callback with a pending cookie sets the admin session and redirects to the admin page", async () => {
  const start = adminLoginStart({
    apiUrl: "https://api-dev.tdei.us",
    secret: SECRET,
    secure: false,
    adminPath: "/tdei-core-dev/admin",
  });
  const res = await adminCallbackResult({
    url: new URL("https://gw.example/tdei-core-dev/auth/callback?code=c&state=s"),
    cookieHeader: cookieOf(start.headers["Set-Cookie"]),
    secret: SECRET,
    secure: false,
    adminPath: "/tdei-core-dev/admin",
    exchangeCode: async () => ({ access_token: jwt({ sub: "u", email: "Boss@X.com" }), expires_in: 600 }),
  });
  assert.equal(res?.status, 302);
  assert.equal(res?.headers.Location, "/tdei-core-dev/admin");
  assert.equal(readAdminSession(cookieOf(res?.headers["Set-Cookie"]), SECRET), "boss@x.com");
});

test("the callback without a pending cookie is not an admin sign-in", async () => {
  const res = await adminCallbackResult({
    url: new URL("https://gw.example/auth/callback?code=c&state=s"),
    cookieHeader: undefined,
    secret: SECRET,
    secure: false,
    adminPath: "/admin",
    exchangeCode: async () => {
      throw new Error("unused");
    },
  });
  assert.equal(res, undefined);
});

test("a failed code exchange or a token without an email gives a 401 page and no session", async () => {
  const start = adminLoginStart({
    apiUrl: "https://api-dev.tdei.us",
    secret: SECRET,
    secure: false,
    adminPath: "/admin",
  });
  const base = {
    url: new URL("https://gw.example/auth/callback?code=c&state=s"),
    cookieHeader: cookieOf(start.headers["Set-Cookie"]),
    secret: SECRET,
    secure: false,
    adminPath: "/admin",
  };
  const failed = await adminCallbackResult({
    ...base,
    exchangeCode: async () => {
      throw new Error("bad");
    },
  });
  assert.equal(failed?.status, 401);
  const noEmail = await adminCallbackResult({
    ...base,
    exchangeCode: async () => ({ access_token: jwt({ sub: "u" }), expires_in: 1 }),
  });
  assert.equal(noEmail?.status, 401);
  assert.doesNotMatch(noEmail?.headers["Set-Cookie"] ?? "", /tdei_admin=[^;]+/);
});

test("resolveAdminEmail prefers the session cookie, then a validated bearer, then the shared login", async () => {
  const cookie = cookieOf(signAdminSession("cookie@x.com", SECRET));
  const deps = {
    secret: SECRET,
    validateBearer: async (b: string) => (b === "good" ? "bearer@x.com" : undefined),
    sharedEmail: () => "shared@x.com",
  };
  assert.equal(await resolveAdminEmail({ cookieHeader: cookie, authorization: "Bearer good" }, deps), "cookie@x.com");
  assert.equal(await resolveAdminEmail({ authorization: "Bearer good" }, deps), "bearer@x.com");
  assert.equal(await resolveAdminEmail({ authorization: "Bearer bad" }, deps), undefined);
  assert.equal(await resolveAdminEmail({}, deps), "shared@x.com");
  assert.equal(await resolveAdminEmail({}, { ...deps, sharedEmail: undefined }), undefined);
});

test("a pending sign-in belongs to the server that started it", async () => {
  const start = adminLoginStart({
    apiUrl: "https://api-dev.tdei.us",
    secret: SECRET,
    secure: false,
    adminPath: "/tdei-core-dev/admin",
  });
  const res = await adminCallbackResult({
    url: new URL("https://gw.example/auth/callback?code=c&state=s"),
    cookieHeader: cookieOf(start.headers["Set-Cookie"]),
    secret: SECRET,
    secure: false,
    adminPath: "/tdei-workspace-dev/admin",
    exchangeCode: async () => {
      throw new Error("must not exchange on another server");
    },
  });
  assert.equal(res, undefined);
});
