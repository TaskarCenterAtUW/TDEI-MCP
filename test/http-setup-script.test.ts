import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  getClientSetupJs,
  isSetupClientTarget,
  isSetupScriptAction,
  normalizeSetupClientTarget,
  renderClientSetupPowershell,
  renderClientSetupScript,
  renderSetupOverview,
  setupActionPath,
  type SetupClientTarget,
} from "../src/http-setup-script.js";
import { renderStatusPage } from "../src/http-status-page.js";
import { resolvePublicBaseUrl } from "../src/http.js";
import { serveTestHttp } from "./helpers/test-http-server.js";

process.env.TDEI_NO_RELAY = "1";

test("installer relays the registered loopback callback to the gateway", () => {
  const js = getClientSetupJs();
  assert.match(js, /sso-callback-relay/);
  assert.match(js, /TDEI_NO_RELAY/);
  assert.match(js, /127\.0\.0\.1/);
});

test("installer relay exits after 10 minutes idle and restarts on demand", () => {
  const js = getClientSetupJs();
  // Client-initiated OAuth (Claude Desktop etc.) opens the loopback callback
  // with no agent hook to start anything, so the relay must be listening when
  // a sign-in starts — but it must not squat the shared port forever. It
  // exits after 10 minutes without traffic (freeing 8765 for other local
  // backends) and the next sign-in restarts it on demand.
  assert.match(js, /IDLE_TIMEOUT_MS/);
  assert.match(js, /process\.exit\(0\)/);
  // A reinstall replaces a relay from the previous install.
  assert.match(js, /sso-callback-relay\.pid/);
  assert.match(js, /process\.kill\(oldPid\)/);
});

test("installer relay hands the browser to every installed gateway in turn", () => {
  const js = getClientSetupJs();
  // Targets live in a shared file so dev + staging + production installs
  // accumulate; the running relay re-reads it on every callback.
  assert.match(js, /sso-callback-targets\.json/);
  assert.match(js, /remoteCallbackUrl\]\.concat/);
  // Each hop is a browser redirect (302), never a proxy: the gateway's
  // pending login is an origin-scoped cookie only the browser can send.
  // tdei_relay_try lets a gateway with no login waiting send it back so the
  // relay can try the next installed gateway.
  assert.match(js, /tdei_relay_try/);
  assert.match(js, /res\.writeHead\(302/);
  // The loopback port stays fixed (Keycloak registers a single port across envs).
  assert.match(js, /const port = 8765;/);
});

const CLIENTS: SetupClientTarget[] = ["codex", "opencode", "claude-cli", "claude-desktop", "vscode", "cursor", "zed"];

test("sh and ps1 installers embed the identical node program", () => {
  const shared = getClientSetupJs();
  assert.ok(shared.length > 1000);
  for (const client of CLIENTS) {
    const sh = renderClientSetupScript(client, "http://192.168.50.11:8080", 8765);
    const shJs = `${sh.split(`<<'EOF'\n`)[1]!.split("\nEOF")[0]!}\n`;
    assert.equal(shJs, shared, `sh wrapper diverged for ${client}`);

    const ps = renderClientSetupPowershell(client, "http://192.168.50.11:8080", 8765);
    const psJs = `${ps.split("$setupJs = @'\n")[1]!.split("\n'@")[0]!}\n`;
    assert.equal(psJs, shared, `ps1 wrapper diverged for ${client}`);
  }
});

test("shared node program is here-string safe for PowerShell", () => {
  for (const line of getClientSetupJs().split("\n")) {
    assert.notEqual(line, "'@", "a line would terminate the PowerShell here-string early");
  }
});

test("unknown setup client is rejected, legacy claude aliases to claude-cli", () => {
  assert.equal(isSetupClientTarget("bogus"), false);
  assert.equal(isSetupClientTarget("codex.ps1"), false);
  assert.equal(isSetupClientTarget("claude"), false);
  assert.equal(normalizeSetupClientTarget("claude"), "claude-cli");
  assert.equal(normalizeSetupClientTarget("CLAUDE-DESKTOP"), "claude-desktop");
  assert.equal(normalizeSetupClientTarget("bogus"), undefined);
});

test("overview advertises sh (mac/ubuntu) and ps1 (windows) installers", () => {
  const overview = renderSetupOverview("http://192.168.50.11:8080", "/mcp");
  for (const client of CLIENTS) {
    assert.match(overview, new RegExp(`curl -fsSL http://192\\.168\\.50\\.11:8080/mcp/setup/${client} \\| sh`));
    assert.match(overview, new RegExp(`irm http://192\\.168\\.50\\.11:8080/mcp/setup/${client}\\.ps1 \\| iex`));
  }
  const custom = renderSetupOverview("http://h:1", "/custom");
  assert.match(custom, /\/custom\/setup\/codex \| sh/);
  assert.match(custom, /\/custom\/setup\/codex\.ps1 \| iex/);
  // Restart instructions must be in clear view, not buried.
  assert.match(overview, /RESTART REQUIRED/);
  assert.match(overview, /Claude Desktop:.*Cmd\+Q/);
  assert.match(overview, /first call starts the TDEI sign-in/);
});

test("ps1 installer carries defaults and cleans up its temp file", () => {
  const ps = renderClientSetupPowershell("vscode", "http://192.168.50.11:8080", 8765);
  assert.match(ps, /\$ErrorActionPreference = "Stop"/);
  assert.match(ps, /Get-Command node/);
  assert.match(ps, /\$McpUrl = 'http:\/\/192\.168\.50\.11:8080\/mcp'/);
  assert.match(ps, /& node \$tempFile \$Client \$McpUrl \$RemoteCallbackUrl "\$CallbackPort"/);
  assert.match(ps, /Remove-Item -Path \$tempFile/);
});

test("ps1-embedded program configures a client exactly like the sh one", () => {
  // Simulates what the .ps1 does on Windows: drop the here-string body to a
  // temp .cjs file and run `node <tmp> <client> <mcpUrl> <callbackUrl> <port>`.
  const ps = renderClientSetupPowershell("codex", "http://192.168.50.11:8080", 8765);
  const js = `${ps.split("$setupJs = @'\n")[1]!.split("\n'@")[0]!}\n`;
  const home = mkdtempSync(join(tmpdir(), "tdei-ps1-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, js);
    execFileSync(
      process.execPath,
      [tmp, "codex", "http://192.168.50.11:8080/mcp", "http://192.168.50.11:8080/auth/callback", "8765"],
      { env: { ...process.env, HOME: home } },
    );
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf-8");
    assert.match(toml, /\[mcp_servers\.tdei\]/);
    assert.match(toml, /url = "http:\/\/192\.168\.50\.11:8080\/mcp"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("claude-desktop program targets the Desktop config, not the CLI file", () => {
  const ps = renderClientSetupPowershell("claude-desktop", "http://192.168.50.11:8080", 8765);
  const js = `${ps.split("$setupJs = @'\n")[1]!.split("\n'@")[0]!}\n`;
  const home = mkdtempSync(join(tmpdir(), "tdei-desktop-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, js);
    execFileSync(
      process.execPath,
      [tmp, "claude-desktop", "http://192.168.50.11:8080/mcp", "http://192.168.50.11:8080/auth/callback", "8765"],
      { env: { ...process.env, HOME: home } },
    );
    const expected =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : process.platform === "win32"
          ? join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
          : join(home, ".config", "Claude", "claude_desktop_config.json");
    const doc = JSON.parse(readFileSync(expected, "utf-8")) as {
      mcpServers: { tdei: { command: string; args: string[]; type?: string; url?: string } };
    };
    // Claude Desktop rejects remote ({type:"http",url}) entries outright, so the
    // installer must register a stdio mcp-remote bridge instead.
    assert.equal(doc.mcpServers.tdei.command, "npx");
    assert.deepEqual(doc.mcpServers.tdei.args, ["-y", "mcp-remote", "http://192.168.50.11:8080/mcp", "--allow-http"]);
    assert.equal(doc.mcpServers.tdei.type, undefined);
    assert.equal(doc.mcpServers.tdei.url, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("claude-desktop bridge omits --allow-http for https endpoints", () => {
  const ps = renderClientSetupPowershell("claude-desktop", "https://tdei.example.org", 8765);
  const js = `${ps.split("$setupJs = @'\n")[1]!.split("\n'@")[0]!}\n`;
  const home = mkdtempSync(join(tmpdir(), "tdei-desktop-https-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, js);
    execFileSync(
      process.execPath,
      [tmp, "claude-desktop", "https://tdei.example.org/mcp", "https://tdei.example.org/auth/callback", "8765"],
      { env: { ...process.env, HOME: home } },
    );
    const expected =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : process.platform === "win32"
          ? join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
          : join(home, ".config", "Claude", "claude_desktop_config.json");
    const doc = JSON.parse(readFileSync(expected, "utf-8")) as {
      mcpServers: { tdei: { command: string; args: string[] } };
    };
    assert.deepEqual(doc.mcpServers.tdei.args, ["-y", "mcp-remote", "https://tdei.example.org/mcp"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installer stdout prints a clear restart step for every client", () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-restart-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, getClientSetupJs());
    const expected: Record<SetupClientTarget, RegExp> = {
      codex: /Quit and reopen Codex/,
      opencode: /Quit and reopen OpenCode/,
      "claude-cli": /Exit Claude Code/,
      "claude-desktop": /Fully quit Claude Desktop.*Cmd\+Q/,
      vscode: /Reload VS Code|Reload Window/,
      cursor: /reopen Cursor/,
      zed: /Agent panel/,
    };
    for (const client of CLIENTS) {
      const out = execFileSync(
        process.execPath,
        [tmp, client, "https://tdei.example.org/mcp", "https://tdei.example.org/auth/callback", "8765"],
        { env: { ...process.env, HOME: home } },
      ).toString();
      assert.match(out, /RESTART REQUIRED/, `${client} must print a restart banner`);
      assert.match(out, expected[client], `${client} must print its own restart step`);
      assert.match(out, /first call starts the TDEI sign-in/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status page shows per-client restart steps in clear view", () => {
  const html = renderStatusPage("http://192.168.50.11:3000", "/mcp");
  assert.match(html, /Restart required/);
  assert.match(html, /Cmd\+Q/);
  assert.match(html, /Reload Window/);
  assert.match(html, /first call starts the TDEI sign-in/);
  assert.doesNotMatch(html, /tdei_sso_login/);
});

test("status page builder generates install/update/remove commands with no manual edits", () => {
  const html = renderStatusPage("http://192.168.50.11:3000", "/mcp");
  for (const id of [
    "tdei-env",
    "tdei-spec",
    "tdei-method",
    "tdei-harness",
    "tdei-os",
    "tdei-action",
    "tdei-command",
    "tdei-hint",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `builder must render #${id}`);
  }
  for (const env of ["dev", "stage", "prod"]) {
    assert.match(html, new RegExp(`<option value="${env}">`), `env dropdown must offer ${env}`);
  }
  for (const spec of ["both", "core", "workspace"]) {
    assert.match(html, new RegExp(`<option value="${spec}">`), `connectors dropdown must offer ${spec}`);
  }
  for (const method of ["npx", "script", "all"]) {
    assert.match(html, new RegExp(`<option value="${method}">`), `method dropdown must offer ${method}`);
  }
  for (const client of ["codex", "opencode", "claude-cli", "claude-desktop", "vscode", "cursor", "zed"]) {
    assert.match(html, new RegExp(`<option value="${client}">`), `client dropdown must offer ${client}`);
  }
  for (const action of ["install", "update", "uninstall"]) {
    assert.match(html, new RegExp(`<option value="${action}">`), `purpose dropdown must offer ${action}`);
  }
  assert.match(html, /<option value="sh">/, "os dropdown must offer macOS / Linux");
  assert.match(html, /<option value="ps1">/, "os dropdown must offer Windows");
  // Default (no-JS) command is a working per-client shell script (shown first),
  // and the live builder covers every combination without the user editing the command text.
  assert.match(
    html,
    /curl -fsSL 'http:\/\/192\.168\.50\.11:3000\/tdei-core-dev\/mcp\/setup\/codex\?with=tdei-workspace-dev' \| sh/,
  );
  // Script option is shown first (default); all-clients interactive second, npx last.
  assert.match(
    html,
    /<option value="script">Per-client script \(recommended\)<\/option>[\s\S]*<option value="all">All clients \(interactive\)<\/option>[\s\S]*<option value="npx">/,
  );
  // The live builder covers the all-clients method (one command, Y/n per client).
  assert.match(html, /method === 'all' \? 'all' : client/);
  assert.match(html, /Prompts Y\/n for each client/);
  assert.match(html, /TDEI_SERVER_NAMES/);
  assert.match(html, /TDEI_NPX_PREFIX/);
  assert.match(html, /method === 'all' \? 'all' : client/);
  assert.match(html, /action === 'install' \? who/);
  assert.match(html, /\.ps1/);
  assert.match(html, /\| iex/);
});

test("setup script for a named gateway registers that mcps.json name", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const sh = await (await fetch(`${handle.url}/mcp/setup/cursor`)).text();
    assert.match(sh, /SERVER_NAME="tdei-core-dev"/);
    const overview = await (await fetch(`${handle.url}/mcp/setup`)).text();
    assert.match(overview, /Client entry name: tdei-core-dev/);
    const html = await (await fetch(`${handle.url}/`)).text();
    assert.match(html, /tdei-core-dev/);
  } finally {
    await handle.close();
  }
});

test("setup endpoints serve sh + ps1 installers and reject unknown clients", async () => {
  const handle = await serveTestHttp({});
  const escapedOrigin = handle.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    const overview = await fetch(`${handle.url}/mcp/setup`);
    assert.equal(overview.status, 200);
    const overviewText = await overview.text();
    assert.match(overviewText, /\.ps1 \| iex/);

    const sh = await fetch(`${handle.url}/mcp/setup/codex`);
    assert.equal(sh.status, 200);
    assert.match(sh.headers.get("content-type") ?? "", /shellscript/);

    const ps = await fetch(`${handle.url}/mcp/setup/codex.ps1`);
    assert.equal(ps.status, 200);
    const psText = await ps.text();
    assert.match(psText, /\$ErrorActionPreference/);
    assert.match(psText, /configureCodex/);
    assert.match(psText, new RegExp(`${escapedOrigin}/mcp`));

    const bogus = await fetch(`${handle.url}/mcp/setup/bogus.ps1`);
    assert.equal(bogus.status, 404);
    assert.match(await bogus.text(), /TDEI_SETUP_CLIENT_UNKNOWN/);

    const cli = await fetch(`${handle.url}/mcp/setup/claude-cli.ps1`);
    assert.equal(cli.status, 200);
    assert.match(await cli.text(), /\.claude\.json/);

    const desktop = await fetch(`${handle.url}/mcp/setup/claude-desktop`);
    assert.equal(desktop.status, 200);
    assert.match(await desktop.text(), /claude_desktop_config\.json/);

    const legacy = await fetch(`${handle.url}/mcp/setup/claude`);
    assert.equal(legacy.status, 200);
    assert.match(await legacy.text(), /\.claude\.json/);

    const update = await fetch(`${handle.url}/mcp/setup/update/codex`);
    assert.equal(update.status, 200);
    assert.match(await update.text(), /ACTION="update"/);

    const uninstall = await fetch(`${handle.url}/mcp/setup/uninstall/cursor`);
    assert.equal(uninstall.status, 200);
    assert.match(await uninstall.text(), /ACTION="uninstall"/);

    const uninstallPs = await fetch(`${handle.url}/mcp/setup/uninstall/vscode.ps1`);
    assert.equal(uninstallPs.status, 200);
    assert.match(await uninstallPs.text(), /\$Action = 'uninstall'/);

    const cleanup = await fetch(`${handle.url}/mcp/setup/cleanup/claude-desktop`);
    assert.equal(cleanup.status, 200);
    assert.match(await cleanup.text(), /ACTION="cleanup"/);

    const cleanupAll = await fetch(`${handle.url}/mcp/setup/cleanup/all`);
    assert.equal(cleanupAll.status, 200);
    assert.match(await cleanupAll.text(), /CLIENT="all"/);

    const cleanupAllPs = await fetch(`${handle.url}/mcp/setup/cleanup/all.ps1`);
    assert.equal(cleanupAllPs.status, 200);
    assert.match(await cleanupAllPs.text(), /\$Action = 'cleanup'/);

    // "all" covers every client: cleanup sweeps silently, install/update/uninstall prompt Y/n per client.
    assert.equal((await fetch(`${handle.url}/mcp/setup/all`)).status, 200);
    const installAll = await fetch(`${handle.url}/mcp/setup/all`);
    assert.match(await installAll.text(), /Install for|Prompts for each client|Y\/n/);
    assert.equal((await fetch(`${handle.url}/mcp/setup/update/all`)).status, 200);
    assert.match(await (await fetch(`${handle.url}/mcp/setup/update/all`)).text(), /ACTION="update"/);
    assert.equal((await fetch(`${handle.url}/mcp/setup/uninstall/all`)).status, 200);
    assert.match(await (await fetch(`${handle.url}/mcp/setup/uninstall/all`)).text(), /ACTION="uninstall"/);
    assert.equal((await fetch(`${handle.url}/mcp/setup/all.ps1`)).status, 200);
    assert.match(await (await fetch(`${handle.url}/mcp/setup/all.ps1`)).text(), /Read-Host/);

    const updateBogus = await fetch(`${handle.url}/mcp/setup/update/bogus`);
    assert.equal(updateBogus.status, 404);
    assert.match(await updateBogus.text(), /TDEI_SETUP_CLIENT_UNKNOWN/);
  } finally {
    await handle.close();
  }
});

test("setup action helpers accept install/update/uninstall paths", () => {
  assert.equal(isSetupScriptAction("install"), true);
  assert.equal(isSetupScriptAction("update"), true);
  assert.equal(isSetupScriptAction("uninstall"), true);
  assert.equal(isSetupScriptAction("cleanup"), true);
  assert.equal(isSetupScriptAction("bogus"), false);
  assert.equal(setupActionPath("codex"), "codex");
  assert.equal(setupActionPath("codex", "install"), "codex");
  assert.equal(setupActionPath("codex", "update"), "update/codex");
  assert.equal(setupActionPath("cursor", "uninstall"), "uninstall/cursor");
});

test("overview advertises update and uninstall commands", () => {
  const overview = renderSetupOverview("http://192.168.50.11:8080", "/mcp");
  assert.match(overview, /curl -fsSL http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/update\/codex \| sh/);
  assert.match(overview, /curl -fsSL http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/uninstall\/codex \| sh/);
  assert.match(overview, /irm http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/update\/codex\.ps1 \| iex/);
  assert.match(overview, /irm http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/uninstall\/codex\.ps1 \| iex/);
  // The every-client interactive installer is advertised for sh and PowerShell.
  assert.match(overview, /curl -fsSL http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/all \| sh/);
  assert.match(overview, /irm http:\/\/192\.168\.50\.11:8080\/mcp\/setup\/all\.ps1 \| iex/);
  // The variable must be set on sh (after the pipe); before curl it never reaches the script.
  assert.match(overview, /\| TDEI_CLIENTS="codex cursor" sh/);
  assert.doesNotMatch(overview, /TDEI_CLIENTS="[^"]*" curl/);
});

test("every-client installer prompts per client and honors TDEI_CLIENTS", () => {
  const sh = renderClientSetupScript("all", "http://192.168.50.11:8080", 8765, "install");
  // Interactive: one Y/n prompt per client, reading from the terminal
  // (curl | sh leaves stdin on the pipe), skippable with n.
  assert.match(sh, /for .*\[Y\/n\]/);
  assert.match(sh, /<\/dev\/tty/);
  assert.match(sh, /Skipping \$C\./);
  assert.match(sh, /CLIENTS="codex opencode claude-cli claude-desktop vscode cursor zed"/);
  // Non-interactive escape hatch for automation.
  assert.match(sh, /TDEI_CLIENTS/);
  // Each confirmed client runs the same per-client program (plus ?with= extras).
  assert.match(sh, /for CLIENT in \$SELECTED/);
  assert.match(sh, /\$EXTRA_ENTRIES <<'EOF'/);
  // cleanup/all keeps the old silent sweep (no prompts).
  assert.doesNotMatch(renderClientSetupScript("all", "http://192.168.50.11:8080", 8765, "cleanup"), /\/dev\/tty/);

  const ps = renderClientSetupPowershell("all", "http://h:1", 8765, "install");
  assert.match(ps, /Read-Host/);
  assert.match(ps, /\[Y\/n\]/);
  assert.match(ps, /Skipping \$C\./);
  assert.match(ps, /\$env:TDEI_CLIENTS/);
  const updatePs = renderClientSetupPowershell("all", "http://h:1", 8765, "update");
  assert.match(updatePs, /\$Action = 'update'/);
  assert.match(updatePs, /\$Verb = switch/);
});

test("every-client installer configures only the selected clients", { skip: process.platform === "win32" }, () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-install-all-"));
  try {
    const file = join(home, "install-all.sh");
    writeFileSync(
      file,
      renderClientSetupScript(
        "all",
        "http://192.168.50.11:8080",
        8765,
        "install",
        "/tdei-core-dev/mcp",
        "tdei-core-dev",
        "core",
        ["tdei-workspace-dev"],
      ),
    );
    const out = execFileSync("sh", [file], {
      env: { ...process.env, HOME: home, TDEI_CLIENTS: "codex,cursor bogus" },
      encoding: "utf-8",
    });
    assert.match(out, /unknown client 'bogus' ignored/);
    assert.match(out, /Configured codex \(tdei-core-dev\)/);
    assert.match(out, /Configured cursor \(tdei-workspace-dev\)/);
    // Combined core + workspace entries land in each selected client, and nothing else is touched.
    assert.equal(installedMcpUrl("codex", home, "tdei-core-dev"), "http://192.168.50.11:8080/tdei-core-dev/mcp");
    assert.equal(
      installedMcpUrl("codex", home, "tdei-workspace-dev"),
      "http://192.168.50.11:8080/tdei-workspace-dev/mcp",
    );
    assert.equal(installedMcpUrl("cursor", home, "tdei-core-dev"), "http://192.168.50.11:8080/tdei-core-dev/mcp");
    assert.throws(() => installedMcpUrl("opencode", home, "tdei-core-dev"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "every-client installer changes nothing when there is no terminal to prompt on",
  { skip: process.platform === "win32" },
  () => {
    const home = mkdtempSync(join(tmpdir(), "tdei-install-all-notty-"));
    try {
      const file = join(home, "install-all.sh");
      writeFileSync(file, renderClientSetupScript("all", "http://192.168.50.11:8080", 8765, "install"));
      const env = { ...process.env, HOME: home };
      delete env["TDEI_CLIENTS"];
      // detached => new session => no controlling terminal, so /dev/tty cannot be opened.
      const result = spawnSync("sh", [file], {
        env,
        encoding: "utf-8",
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /nothing was changed/);
      assert.match(result.stderr, /TDEI_CLIENTS='codex cursor' sh/);
      assert.throws(() => installedMcpUrl("codex", home, "tdei"));
      assert.throws(() => installedMcpUrl("cursor", home, "tdei"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("sh and ps1 wrappers pass the action through to the node program", () => {
  for (const client of CLIENTS) {
    const uninstallSh = renderClientSetupScript(client, "http://h:1", 8765, "uninstall");
    assert.match(uninstallSh, /ACTION="uninstall"/);
    assert.match(uninstallSh, /SERVER_NAME="tdei"/);
    assert.match(uninstallSh, /"\$ACTION" "\$SERVER_NAME" "\$PROFILE" \$EXTRA_ENTRIES <<'EOF'/);

    const updatePs = renderClientSetupPowershell(client, "http://h:1", 8765, "update");
    assert.match(updatePs, /\$Action = 'update'/);
    assert.match(updatePs, /\$ServerName = 'tdei'/);
    assert.match(updatePs, /"\$CallbackPort" \$Action \$ServerName \$Profile/);
    // The embedded program is identical across actions — only the wrapper arg differs.
    const js = `${updatePs.split("$setupJs = @'\n")[1]!.split("\n'@")[0]!}\n`;
    assert.equal(js, getClientSetupJs());
  }
});

const NAMED_MCPS = [
  ["tdei-core-dev", "http://dev:3001/tdei-core-dev/mcp"],
  ["tdei-core-staging", "http://stage:3002/tdei-core-staging/mcp"],
  ["tdei-core-production", "http://prod:3003/tdei-core-production/mcp"],
  ["tdei-workspace", "http://ws:3004/tdei-workspace/mcp"],
] as const;

function clientConfigFile(client: SetupClientTarget, home: string): string {
  if (client === "codex") return join(home, ".codex", "config.toml");
  if (client === "opencode") return join(home, ".config", "opencode", "opencode.json");
  if (client === "claude-cli") return join(home, ".claude.json");
  if (client === "claude-desktop") {
    return process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : process.platform === "win32"
        ? join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
        : join(home, ".config", "Claude", "claude_desktop_config.json");
  }
  if (client === "vscode") {
    return process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Code", "User", "mcp.json")
      : process.platform === "win32"
        ? join(home, "AppData", "Roaming", "Code", "User", "mcp.json")
        : join(home, ".config", "Code", "User", "mcp.json");
  }
  if (client === "zed") {
    return process.platform === "win32"
      ? join(home, "AppData", "Roaming", "Zed", "settings.json")
      : join(home, ".config", "zed", "settings.json");
  }
  return join(home, ".cursor", "mcp.json");
}

function installedMcpUrl(client: SetupClientTarget, home: string, name: string): string | undefined {
  const file = clientConfigFile(client, home);
  if (client === "codex") {
    const toml = readFileSync(file, "utf-8");
    const block = new RegExp(`\\[mcp_servers\\.${name}\\][\\s\\S]*?(?=\\n\\[|$)`).exec(toml)?.[0] ?? "";
    return /url = "([^"]+)"/.exec(block)?.[1];
  }
  const doc = JSON.parse(readFileSync(file, "utf-8")) as {
    mcp?: Record<string, { url?: string; args?: string[] }>;
    mcpServers?: Record<string, { url?: string; args?: string[] }>;
    servers?: Record<string, { url?: string; args?: string[] }>;
    context_servers?: Record<string, { url?: string; args?: string[] }>;
  };
  const parent =
    client === "opencode"
      ? doc.mcp
      : client === "vscode"
        ? doc.servers
        : client === "zed"
          ? doc.context_servers
          : doc.mcpServers;
  const entry = parent?.[name];
  if (!entry) return undefined;
  if (client === "claude-desktop") return entry.args?.find((arg) => arg.startsWith("http"));
  return entry.url;
}

test("one harness keeps dev, staging, production, and workspace side by side", () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-named-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, getClientSetupJs());
    const run = (args: string[]) =>
      execFileSync(process.execPath, [tmp, ...args], { env: { ...process.env, HOME: home } }).toString();

    for (const client of CLIENTS) {
      for (const [name, url] of NAMED_MCPS) {
        run([client, url, "http://127.0.0.1:8765/callback", "8765", "install", name]);
      }
      for (const [name, url] of NAMED_MCPS) {
        assert.equal(installedMcpUrl(client, home, name), url, `${client} missing ${name}`);
      }
      assert.equal(installedMcpUrl(client, home, "tdei"), undefined, `${client} collapsed servers into tdei`);

      const updatedDev = "http://dev:3099/tdei-core-dev/mcp";
      const updated = run([client, updatedDev, "http://127.0.0.1:8765/callback", "8765", "update", "tdei-core-dev"]);
      assert.match(updated, new RegExp(`Updated ${client} \\(tdei-core-dev\\)`));
      assert.equal(installedMcpUrl(client, home, "tdei-core-dev"), updatedDev);
      assert.equal(installedMcpUrl(client, home, "tdei-core-staging"), "http://stage:3002/tdei-core-staging/mcp");
      assert.equal(installedMcpUrl(client, home, "tdei-core-production"), "http://prod:3003/tdei-core-production/mcp");
      assert.equal(installedMcpUrl(client, home, "tdei-workspace"), "http://ws:3004/tdei-workspace/mcp");

      const removed = run([
        client,
        "http://ws:3004/tdei-workspace/mcp",
        "http://127.0.0.1:8765/callback",
        "8765",
        "uninstall",
        "tdei-workspace",
      ]);
      assert.match(removed, new RegExp(`Removed tdei-workspace entry \\(${client}\\)`));
      assert.equal(installedMcpUrl(client, home, "tdei-workspace"), undefined);
      assert.equal(installedMcpUrl(client, home, "tdei-core-dev"), updatedDev);
      assert.equal(installedMcpUrl(client, home, "tdei-core-staging"), "http://stage:3002/tdei-core-staging/mcp");
      assert.equal(installedMcpUrl(client, home, "tdei-core-production"), "http://prod:3003/tdei-core-production/mcp");
    }

    const sh = renderClientSetupScript(
      "cursor",
      "http://192.168.50.11:3001",
      8765,
      "install",
      "/tdei-core-dev/mcp",
      "tdei-core-dev",
    );
    assert.match(sh, /SERVER_NAME="tdei-core-dev"/);
    const ps = renderClientSetupPowershell(
      "vscode",
      "http://192.168.50.11:3002",
      8765,
      "install",
      "/tdei-core-staging/mcp",
      "tdei-core-staging",
    );
    assert.match(ps, /\$ServerName = 'tdei-core-staging'/);
    const overview = renderSetupOverview("http://192.168.50.11:3001", "/tdei-core-dev/mcp", "tdei-core-dev");
    assert.match(overview, /Client entry name: tdei-core-dev/);
    assert.match(overview, /replaces only the tdei-core-dev entry/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("update reinstalls and uninstall removes only the tdei entry", () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-update-"));
  try {
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, getClientSetupJs());
    const run = (args: string[]) =>
      execFileSync(process.execPath, [tmp, ...args], { env: { ...process.env, HOME: home } }).toString();

    // JSON client: install, poison the entry + add a sibling, update, uninstall.
    run(["opencode", "http://old:1/mcp", "http://old:1/auth/callback", "8765", "install"]);
    const opencodeFile = join(home, ".config", "opencode", "opencode.json");
    const doc = JSON.parse(readFileSync(opencodeFile, "utf-8")) as {
      mcp: { tdei: { url: string }; other: { type: string } };
    };
    doc.mcp.tdei.url = "http://stale:9/mcp";
    doc.mcp.other = { type: "local" };
    writeFileSync(opencodeFile, JSON.stringify(doc, null, 2));
    const updated = run(["opencode", "http://new:2/mcp", "http://new:2/auth/callback", "8765", "update"]);
    assert.match(updated, /Updated opencode/);
    const afterUpdate = JSON.parse(readFileSync(opencodeFile, "utf-8")) as {
      mcp: { tdei: { url: string }; other: { type: string } };
    };
    assert.equal(afterUpdate.mcp.tdei.url, "http://new:2/mcp");
    assert.deepEqual(afterUpdate.mcp.other, { type: "local" });

    const removed = run(["opencode", "http://new:2/mcp", "http://new:2/auth/callback", "8765", "uninstall"]);
    assert.match(removed, /Removed tdei entry/);
    assert.match(removed, /RESTART REQUIRED/);
    const afterUninstall = JSON.parse(readFileSync(opencodeFile, "utf-8")) as {
      mcp: { tdei?: unknown; other: { type: string } };
    };
    assert.equal(afterUninstall.mcp.tdei, undefined);
    assert.deepEqual(afterUninstall.mcp.other, { type: "local" });

    const noop = run(["opencode", "http://new:2/mcp", "http://new:2/auth/callback", "8765", "uninstall"]);
    assert.match(noop, /nothing to do/);

    // TOML client: sibling sections survive update + uninstall.
    run(["codex", "http://old:1/mcp", "http://old:1/auth/callback", "8765", "install"]);
    const codexFile = join(home, ".codex", "config.toml");
    writeFileSync(codexFile, `[other]\nfoo = 1\n\n${readFileSync(codexFile, "utf-8")}`);
    run(["codex", "http://new:2/mcp", "http://new:2/auth/callback", "8765", "update"]);
    const afterCodexUpdate = readFileSync(codexFile, "utf-8");
    assert.match(afterCodexUpdate, /\[other\]/);
    assert.match(afterCodexUpdate, /url = "http:\/\/new:2\/mcp"/);
    run(["codex", "http://new:2/mcp", "http://new:2/auth/callback", "8765", "uninstall"]);
    const afterCodexUninstall = readFileSync(codexFile, "utf-8");
    assert.doesNotMatch(afterCodexUninstall, /mcp_servers\.tdei/);
    assert.match(afterCodexUninstall, /\[other\]/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolvePublicBaseUrl prefers env override, then X-Forwarded-Proto", () => {
  assert.equal(resolvePublicBaseUrl({ hostHeader: "h:1", fallbackHost: "f:2" }), "http://h:1");
  assert.equal(resolvePublicBaseUrl({ hostHeader: "h", forwardedProto: "https", fallbackHost: "f:2" }), "https://h");
  assert.equal(
    resolvePublicBaseUrl({ hostHeader: "h", forwardedProto: ["https", "http"], fallbackHost: "f:2" }),
    "https://h",
  );
  assert.equal(
    resolvePublicBaseUrl({ hostHeader: "h", forwardedProto: "https, http", fallbackHost: "f:2" }),
    "https://h",
  );
  assert.equal(resolvePublicBaseUrl({ hostHeader: "h", forwardedProto: "gopher", fallbackHost: "f:2" }), "http://h");
  assert.equal(resolvePublicBaseUrl({ fallbackHost: "f:2" }), "http://f:2");
  assert.equal(
    resolvePublicBaseUrl({
      hostHeader: "h",
      forwardedProto: "http",
      envOverride: "https://mcp.example.com/",
      fallbackHost: "f:2",
    }),
    "https://mcp.example.com",
  );
  assert.equal(
    resolvePublicBaseUrl({
      hostHeader: "h",
      forwardedProto: "https",
      envOverride: "ftp://mcp.example.com",
      fallbackHost: "f:2",
    }),
    "https://h",
  );
});

test("status page and setup catalogue advertise https behind a TLS proxy", async () => {
  const handle = await serveTestHttp({});
  const actualPort = new URL(handle.url).port;
  try {
    const headers = { "x-forwarded-proto": "https" };
    const html = await (await fetch(`${handle.url}/`, { headers })).text();
    assert.match(html, new RegExp(`https://127\\.0\\.0\\.1:${actualPort}/mcp`));
    assert.doesNotMatch(html, new RegExp(`curl -fsSL http://127\\.0\\.0\\.1:${actualPort}`));

    const overview = await (await fetch(`${handle.url}/mcp/setup`, { headers })).text();
    assert.match(overview, new RegExp(`curl -fsSL https://127\\.0\\.0\\.1:${actualPort}/mcp/setup/codex \\| sh`));
    assert.match(overview, new RegExp(`irm https://127\\.0\\.0\\.1:${actualPort}/mcp/setup/codex\\.ps1 \\| iex`));

    const sh = await (await fetch(`${handle.url}/mcp/setup/codex`, { headers })).text();
    assert.match(sh, new RegExp(`https://127\\.0\\.0\\.1:${actualPort}/mcp`));

    // Without the proxy header the container-local http origin is kept.
    const plain = await (await fetch(`${handle.url}/mcp/setup`)).text();
    assert.match(plain, new RegExp(`curl -fsSL http://127\\.0\\.0\\.1:${actualPort}/mcp/setup/codex \\| sh`));
  } finally {
    await handle.close();
  }
});

test("TDEI_PUBLIC_BASE_URL override wins over proxy headers", async () => {
  const handle = await serveTestHttp({});
  const prev = process.env.TDEI_PUBLIC_BASE_URL;
  process.env.TDEI_PUBLIC_BASE_URL = "https://mcp.example.com";
  try {
    const headers = { "x-forwarded-proto": "http" };
    const overview = await (await fetch(`${handle.url}/mcp/setup`, { headers })).text();
    assert.match(overview, /curl -fsSL https:\/\/mcp\.example\.com\/mcp\/setup\/codex \| sh/);
    const html = await (await fetch(`${handle.url}/`, { headers })).text();
    assert.match(html, /https:\/\/mcp\.example\.com\/mcp/);
  } finally {
    if (prev === undefined) delete process.env.TDEI_PUBLIC_BASE_URL;
    else process.env.TDEI_PUBLIC_BASE_URL = prev;
    await handle.close();
  }
});

test("cleanup removes every tdei / tdei-* entry across clients and keeps other servers", () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-cleanup-"));
  try {
    const desktop =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : process.platform === "win32"
          ? join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json")
          : join(home, ".config", "Claude", "claude_desktop_config.json");
    mkdirSync(dirname(desktop), { recursive: true });
    writeFileSync(
      desktop,
      JSON.stringify({
        mcpServers: {
          tdei: { command: "npx" },
          "tdei-core-dev": { command: "npx" },
          "tdei-workspace-prod": { command: "npx" },
          "tdei-workspace": { command: "npx" },
          tdeiish: { command: "keep" },
          github: { command: "keep" },
        },
      }),
    );
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { "tdei-core-stage": { type: "http" }, other: { type: "http" } },
        projects: { "/p": { mcpServers: { "tdei-core-dev": { type: "http" }, mine: { type: "http" } } } },
      }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        'model = "x"',
        "",
        "[mcp_servers.tdei-core-dev]",
        'url = "https://a/mcp"',
        "",
        "[mcp_servers.tdei-core-dev.env]",
        'A = "1"',
        "",
        "[mcp_servers.keepme]",
        'url = "https://keep/mcp"',
        "",
        "[mcp_servers.tdei]",
        'url = "https://b/mcp"',
        "",
      ].join("\n"),
    );

    const sh = renderClientSetupScript("all", "http://192.168.50.11:8080", 8765, "cleanup");
    const js = sh.split("<<'EOF'\n")[1]!.split("\nEOF")[0]!;
    const tmp = join(home, "setup.cjs");
    writeFileSync(tmp, `${js}\n`);
    const out = execFileSync(
      process.execPath,
      [
        tmp,
        "all",
        "http://192.168.50.11:8080/mcp",
        "http://192.168.50.11:8080/auth/callback",
        "8765",
        "cleanup",
        "tdei",
      ],
      { env: { ...process.env, HOME: home }, encoding: "utf-8" },
    );

    const d = JSON.parse(readFileSync(desktop, "utf-8")) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(d.mcpServers).sort(), ["github", "tdeiish"]);

    const c = JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
      projects: Record<string, { mcpServers: Record<string, unknown> }>;
    };
    assert.deepEqual(Object.keys(c.mcpServers), ["other"]);
    assert.deepEqual(Object.keys(c.projects["/p"]!.mcpServers), ["mine"]);

    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf-8");
    assert.doesNotMatch(toml, /tdei/);
    assert.match(toml, /\[mcp_servers\.keepme\]/);
    assert.match(toml, /model = "x"/);

    assert.match(out, /RESTART REQUIRED/);
    assert.match(out, /Removed 5 TDEI MCP entries|Removed \d+ TDEI MCP entries/);

    // Re-running is a clean no-op.
    const again = execFileSync(
      process.execPath,
      [tmp, "claude-desktop", "http://x/mcp", "http://x/auth/callback", "8765", "cleanup", "tdei"],
      { env: { ...process.env, HOME: home }, encoding: "utf-8" },
    );
    assert.match(again, /nothing to do/);
    assert.match(again, /Removed 0 TDEI MCP entries/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("combined installer configures, updates and removes core + workspace entries together", () => {
  const home = mkdtempSync(join(tmpdir(), "tdei-combined-"));
  try {
    const run = (action: "install" | "update" | "uninstall") =>
      execFileSync(
        "sh",
        [
          "-c",
          renderClientSetupScript(
            "claude-cli",
            "https://gw.example.org",
            8765,
            action,
            "/tdei-core-dev/mcp",
            "tdei-core-dev",
            "core",
            ["tdei-workspace-dev", "tdei-workspace-dev", "bad name!", "tdei-core-dev"],
          ),
        ],
        { env: { ...process.env, HOME: home, TDEI_NO_RELAY: "1" }, encoding: "utf-8" },
      );
    const entries = () =>
      (JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8")) as { mcpServers: Record<string, { url: string }> })
        .mcpServers;

    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { other: { type: "http", url: "x" } } }));
    const out = run("install");
    assert.deepEqual(entries(), {
      other: { type: "http", url: "x" },
      "tdei-core-dev": { type: "http", url: "https://gw.example.org/tdei-core-dev/mcp" },
      "tdei-workspace-dev": { type: "http", url: "https://gw.example.org/tdei-workspace-dev/mcp" },
    });
    assert.match(out, /Configured claude-cli \(tdei-core-dev\)/);
    assert.match(out, /Configured claude-cli \(tdei-workspace-dev\)/);
    assert.match(out, /tdei_list_my_project_groups/);
    assert.match(out, /get_my_workspaces/);
    assert.equal(out.match(/RESTART REQUIRED/g)?.length, 1);

    run("update");
    assert.equal(Object.keys(entries()).length, 3);

    assert.match(run("uninstall"), /Removed tdei-workspace-dev/);
    assert.deepEqual(Object.keys(entries()), ["other"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("?with= on the setup route adds the other entry to sh and ps1 installers", async () => {
  const handle = await serveTestHttp({ gatewaySlug: "tdei-core-dev" });
  try {
    const sh = await (await fetch(`${handle.url}/mcp/setup/claude-desktop?with=tdei-workspace-dev`)).text();
    assert.match(sh, /EXTRA_ENTRIES="tdei-workspace-dev\|workspace\|http:\/\/[^"]+\/tdei-workspace-dev\/mcp"/);
    const ps = await (await fetch(`${handle.url}/mcp/setup/update/claude-desktop.ps1?with=tdei-workspace-dev`)).text();
    assert.match(ps, /\$ExtraEntries = @\('tdei-workspace-dev\|workspace\|http:\/\/[^']+\/tdei-workspace-dev\/mcp'\)/);
    assert.match(ps, /@ExtraEntries/);
    const plain = await (await fetch(`${handle.url}/mcp/setup/claude-desktop`)).text();
    assert.match(plain, /EXTRA_ENTRIES=""/);
  } finally {
    await handle.close();
  }
});

test("server status page is a 3-step installer with one generated command", () => {
  const html = renderStatusPage("https://gw.example.org", "/tdei-core-dev/mcp", "tdei-core-dev", "core");
  // Step 1: environment + connectors.
  for (const id of ["tdei-env", "tdei-spec"]) {
    assert.match(html, new RegExp(`id="${id}"`), `step 1 must render #${id}`);
  }
  for (const env of ["dev", "stage", "prod"]) {
    assert.match(html, new RegExp(`<option value="${env}">`), `env dropdown must offer ${env}`);
  }
  for (const spec of ["both", "core", "workspace"]) {
    assert.match(html, new RegExp(`<option value="${spec}">`), `connectors dropdown must offer ${spec}`);
  }
  // Step 2: method + purpose (+ client/os for the script method).
  for (const id of ["tdei-method", "tdei-harness", "tdei-os", "tdei-action"]) {
    assert.match(html, new RegExp(`id="${id}"`), `step 2 must render #${id}`);
  }
  assert.match(html, /<option value="npx">/, "method dropdown must offer npx");
  assert.match(html, /<option value="script">/, "method dropdown must offer script");
  // Step 3: one generated command with a copy button.
  assert.match(html, /id="tdei-command"/, "step 3 must render #tdei-command");
  // No-JS default is a working per-client shell install for this environment (both connectors).
  assert.match(
    html,
    /curl -fsSL 'https:\/\/gw\.example\.org\/tdei-core-dev\/mcp\/setup\/codex\?with=tdei-workspace-dev' \| sh/,
  );
  assert.match(
    html,
    /<option value="script">Per-client script \(recommended\)<\/option>[\s\S]*<option value="all">All clients \(interactive\)<\/option>[\s\S]*<option value="npx">/,
  );
  // The live builder covers every combination: npx install/update plus the
  // global cleanup for Remove, and the per-client sh/ps1 scripts.
  assert.match(html, /TDEI_NPX_PREFIX \+ ' cleanup'/);
  assert.match(html, /--profile ' \+ spec|--profile "\s*\+ spec|\+ ' --profile ' \+ spec/);
  assert.match(html, /method === 'all' \? 'all' : client/);
  assert.match(html, /action === 'install' \? who/);
  assert.match(html, /\.ps1/);
  assert.match(html, /\| iex/);
  // Windows + both connectors: .ps1 must sit before ?with=, or the setup
  // route serves the sh installer and PowerShell dies on `if ! command ...`.
  assert.match(html, /scriptPath \+ '\.ps1' \+ withQuery/);
  assert.doesNotMatch(html, /tdeiQuote\(url \+ '\.ps1'\)/);
  assert.match(html, /white-space: pre-wrap/);
  assert.doesNotMatch(html, /id="tdei-npx"/);
  assert.doesNotMatch(html, /id="tdei-details"/);

  const staging = renderStatusPage(
    "https://gw.example.org",
    "/tdei-workspace-stage/mcp",
    "tdei-workspace-stage",
    "workspace",
  );
  assert.match(staging, /tdei-core-staging\/mcp\/setup\/codex\?with=tdei-workspace-stage/);

  // A name that maps to no environment still renders a working installer (dev default).
  const unknown = renderStatusPage("https://gw.example.org", "/mcp", undefined, "core");
  assert.match(
    unknown,
    /curl -fsSL 'https:\/\/gw\.example\.org\/tdei-core-dev\/mcp\/setup\/codex\?with=tdei-workspace-dev' \| sh/,
  );
});

// The generator imports the compiled output, which a clean checkout only has after `pnpm build`.
const hasBuild = existsSync(new URL("../dist/setup/targets.js", import.meta.url));

test("gateway page is a 3-step installer for every environment", { skip: !hasBuild }, () => {
  const sp = mkdtempSync(join(tmpdir(), "tdei-gw-page-"));
  try {
    const out = join(sp, "gateway.html");
    execFileSync(
      process.execPath,
      [
        "scripts/generate-nginx-conf.mjs",
        "--file",
        "mcps.json",
        "--out",
        join(sp, "nginx.conf"),
        "--html-out",
        out,
        "--direct",
      ],
      { encoding: "utf-8" },
    );
    const html = readFileSync(out, "utf-8");
    // Step 1: environment + connectors. Step 2: method + purpose (+ client/os).
    // Step 3: one generated command.
    for (const id of [
      "tdei-env",
      "tdei-spec",
      "tdei-method",
      "tdei-action",
      "tdei-harness",
      "tdei-os",
      "tdei-command",
      "tdei-hint",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `gateway page must render #${id}`);
    }
    for (const env of ["dev", "stage", "prod"]) {
      assert.match(html, new RegExp(`<option value="${env}">`), `env dropdown must offer ${env}`);
    }
    // Commands wrap (no horizontal scroll hides the tail).
    assert.match(html, /white-space: pre-wrap/);
    assert.doesNotMatch(html, /overflow-x: auto/);
    assert.doesNotMatch(html, /id="tdei-npx"/);
    assert.doesNotMatch(html, /id="tdei-details"/);
    // Connector choices resolve to the right entries: both installs the core
    // setup plus the workspace companion, Remove maps to the global cleanup.
    assert.match(html, /"workspace":\{"name":"tdei-workspace-dev"/);
    assert.match(html, /\?with=' \+|with=.*\.join/);
    // Windows + both connectors: .ps1 must sit before ?with= (see status-page test).
    assert.match(html, /scriptPath \+ '\.ps1' \+ withQuery/);
    assert.doesNotMatch(html, /tdeiQuote\(url \+ '\.ps1'\)/);
    // Every entry carries a real setup path. A missing `setup` makes the page
    // do `location.origin + undefined` (https://host.ioundefined/<client>).
    for (const entry of ["tdei-core-dev", "tdei-workspace-dev"]) {
      assert.match(
        html,
        new RegExp(`"setup":"/${entry}/mcp/setup"`),
        `gateway page must embed the setup path for ${entry}`,
      );
    }
    assert.doesNotMatch(html, /"setup":undefined/);
    assert.match(html, /TDEI_NPX_PREFIX \+ ' cleanup'/);
    // The interactive every-client method is offered alongside per-client and npx.
    assert.match(html, /<option value="all">All clients \(interactive\)<\/option>/);
    assert.match(html, /method === 'all' \? 'all' : client/);
    // One copy button per generated command plus restarts + sign-in explanation.
    assert.match(html, /Restart required/);
    assert.match(html, /first call starts the TDEI sign-in/);
  } finally {
    rmSync(sp, { recursive: true, force: true });
  }
});
