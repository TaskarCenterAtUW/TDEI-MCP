import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { accessToken, login, preserveRelayState } from "../src/cli/auth.js";
import { writeRelayFiles } from "../src/setup/relay.js";
import { resolveTarget, type Target } from "../src/cli/targets.js";
import { readTokens, tokenPath, writeTokens } from "../src/cli/token-store.js";
import { cli } from "./helpers/cli.js";

const home = () => mkdtempSync(join(tmpdir(), "tdei-auth-"));

async function fakeOAuth(run: (target: Target, forms: URLSearchParams[], authorize: URL[]) => Promise<void>) {
  const forms: URLSearchParams[] = [];
  const authorize: URL[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/authorize")) {
      authorize.push(url);
      const back = new URL(url.searchParams.get("redirect_uri") as string);
      back.searchParams.set("code", "the-code");
      back.searchParams.set("state", url.searchParams.get("state") as string);
      response.writeHead(302, { Location: back.toString() }).end();
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      const form = new URLSearchParams(body);
      forms.push(form);
      if (form.get("refresh_token") === "dead") return void response.writeHead(400).end("{}");
      if (form.get("refresh_token") === "down") return void response.writeHead(502).end("bad gateway");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 1800 }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  try {
    await run(resolveTarget("dev", "core", `http://127.0.0.1:${port}`), forms, authorize);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const io = {
  openUrl: (url: string) => void fetch(url).then((response) => response.text()),
  stderr: () => undefined,
  startRelay: async () => true,
  timeoutMs: 5000,
};

test("login uses PKCE with a loopback redirect", async () => {
  await fakeOAuth(async (target, forms, authorize) => {
    const tokens = await login(target, io);
    assert.equal(tokens.accessToken, "access-1");
    assert.equal(tokens.gateway, target.gatewayOrigin);
    const query = authorize[0]?.searchParams;
    assert.equal(query?.get("response_type"), "code");
    assert.equal(query?.get("code_challenge_method"), "S256");
    assert.match(query?.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\//);
    const verifier = forms[0]?.get("code_verifier") ?? "";
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), query?.get("code_challenge"));
  });
});

test("login rejects a wrong state, a busy relay port and a timeout", async () => {
  await fakeOAuth(async (target) => {
    const forged = {
      ...io,
      timeoutMs: 1000,
      openUrl: (url: string) => {
        const back = new URL(new URL(url).searchParams.get("redirect_uri") as string);
        back.search = "?code=x&state=wrong";
        void fetch(back).then((response) => response.text());
      },
    };
    await assert.rejects(() => login(target, forged), /state/);
    await assert.rejects(() => login(target, { ...io, startRelay: async () => false }), /8765/);
    await assert.rejects(() => login(target, { ...io, openUrl: () => undefined, timeoutMs: 50 }), /Timed out/);
  });
});

test("stored tokens are private, refreshed, and bound to their gateway", async () => {
  await fakeOAuth(async (target) => {
    const dir = home();
    const stored = {
      accessToken: "old",
      refreshToken: "r",
      expiresAt: Date.now() + 1000,
      gateway: target.gatewayOrigin,
    };
    writeTokens(dir, target.name, stored);
    assert.equal(statSync(tokenPath(dir, target.name)).mode & 0o777, 0o600);
    assert.equal(await accessToken(target, dir, { TDEI_TOKEN: "from-env" }), "from-env");
    assert.equal(await accessToken(target, dir, {}), "access-1");
    assert.equal(readTokens(dir, target.name)?.refreshToken, "refresh-1");
    assert.equal(await accessToken({ ...target, gatewayOrigin: "https://other.example.com" }, dir, {}), undefined);

    writeTokens(dir, target.name, { ...stored, refreshToken: "dead" });
    assert.equal(await accessToken(target, dir, {}), undefined);
    writeFileSync(tokenPath(dir, target.name), "not json", { mode: 0o600 });
    assert.equal(await accessToken(target, dir, {}), undefined);
    writeTokens(dir, target.name, stored);
    chmodSync(tokenPath(dir, target.name), 0o644);
    await assert.rejects(() => accessToken(target, dir, {}), /permissions/);
  });
});

test("auth status and logout never print a token; broken files exit 3", async () => {
  const dir = home();
  const url = "https://gw.example.com";
  const stored = { accessToken: "stored-secret", expiresAt: Date.now() + 3_600_000, gateway: url };
  writeTokens(dir, "tdei-core-dev", stored);
  const run = (action: string) => cli(["auth", action, "--env", "dev"], { url, home: dir });
  const status = await run("status");
  assert.equal(status.code, 0, status.stderr);
  assert.equal((JSON.parse(status.stdout) as { signedIn: boolean }).signedIn, true);
  assert.doesNotMatch(status.stdout + status.stderr, /stored-secret/);
  assert.equal((await run("logout")).code, 0);
  assert.equal(existsSync(tokenPath(dir, "tdei-core-dev")), false);

  writeTokens(dir, "tdei-core-dev", stored);
  chmodSync(tokenPath(dir, "tdei-core-dev"), 0o644);
  const open = await cli(["call", "x", "--env", "dev"], { url, home: dir });
  assert.equal(open.code, 3);
  assert.match(open.stderr, /tdei auth login/);
});

test("a plain http gateway is refused unless it is loopback", async () => {
  const result = await cli(["tools", "list", "--env", "dev"], { url: "http://gw.example.com" });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /https/);
});

test("a gateway outage during refresh is a server failure, not a sign-in one", async () => {
  await fakeOAuth(async (target) => {
    const dir = home();
    const stored = { accessToken: "old", refreshToken: "down", expiresAt: 0, gateway: target.gatewayOrigin };
    writeTokens(dir, target.name, stored);
    await assert.rejects(() => accessToken(target, dir, {}), { exitCode: 5 });
    const unreachable = { ...target, oauthBase: "http://127.0.0.1:1/oauth" };
    await assert.rejects(() => accessToken(unreachable, dir, {}), { exitCode: 5 });
  });
});

test("login leaves the machine's relay targets as it found them", () => {
  const dir = home();
  const targets = join(dir, ".tdei-mcp", "sso-callback-targets.json");
  const script = join(dir, ".tdei-mcp", "sso-callback-relay.cjs");
  const restoreEmpty = preserveRelayState(dir);
  writeRelayFiles(dir, "https://other.example.com", 18999);
  restoreEmpty();
  assert.deepEqual([existsSync(targets), existsSync(script)], [false, false]);

  writeRelayFiles(dir, "https://installed.example.com", 18999);
  const before = [readFileSync(targets, "utf-8"), readFileSync(script, "utf-8")];
  const restore = preserveRelayState(dir);
  writeRelayFiles(dir, "https://other.example.com", 18999);
  restore();
  assert.deepEqual([readFileSync(targets, "utf-8"), readFileSync(script, "utf-8")], before);
});
