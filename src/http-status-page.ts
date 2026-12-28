import type { TdeiServerProfile } from "./intents/server-instructions.js";
import { installCopy } from "./tdei-shared/install-copy.js";
import { BUILD } from "./build-info.js";
import { clientMcpName } from "./http-setup-script.js";
import { REGISTERED_SSO_REDIRECT_URI } from "./sso-public-callback.js";
import { npxSetupCommand, SETUP_SERVER_NAMES, setupEnvForServer } from "./setup/targets.js";

interface StatusPageUrls {
  origin: string;
  mcpUrl: string;
  setupBase: string;
  healthUrl: string;
  callbackUrl: string;
}

function statusPageUrls(publicBaseUrl: string, basePath = "/mcp", _gatewaySlug?: string): StatusPageUrls {
  const origin = publicBaseUrl.replace(/\/$/, "");
  const prefix = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  return {
    origin,
    mcpUrl: `${origin}${prefix || "/mcp"}`,
    setupBase: `${origin}${prefix || "/mcp"}/setup`,
    healthUrl: `${origin}/health`,
    callbackUrl: REGISTERED_SSO_REDIRECT_URI,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Self-contained status + install dashboard.
 * Live values are fetched client-side from GET /health so the HTML
 * itself needs no templated secrets and has no new dependencies.
 */
export function renderStatusPage(
  publicBaseUrl: string,
  basePath = "/mcp",
  gatewaySlug?: string,
  profile: TdeiServerProfile = "core",
): string {
  const copy = installCopy(profile);
  const urls = statusPageUrls(publicBaseUrl, basePath, gatewaySlug);
  const mcpName = clientMcpName(gatewaySlug);
  const e = escapeHtml;
  // Full deployed version: package.json version + the full commit SHA that CI
  // baked into the image (GIT_SHA -> TDEI_MCP_BUILD_SHA), e.g.
  // 0.1.0+f3bda3c63fdd426841f31d93a65f83bc046cd0ab. Baked into the HTML
  // server-side so the version is visible before (or without) the health
  // fetch; the status table refreshes it from GET /health.
  const buildVersion = BUILD.sha && BUILD.sha !== "unknown" ? `${BUILD.version}+${BUILD.sha}` : BUILD.version;
  const copyIcons = `<svg class="icon-copy" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 5.5v-3a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h3" stroke="currentColor" stroke-width="1.5"/></svg><svg class="icon-check" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8.5l3.5 3.5L13 5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  // This page serves one environment; the installer still lets the user pick
  // which connectors of that environment to add.
  const defaultEnv = setupEnvForServer(mcpName) ?? "dev";
  const npxPrefix = npxSetupCommand(BUILD.sha);
  const entryNames = SETUP_SERVER_NAMES[defaultEnv];
  const defaultEntries = `${entryNames.core}, ${entryNames.workspace}`;
  // Default (no-JS) command is the per-client shell script (shown first);
  // the npx installer remains available via the Method dropdown.
  const defaultPrimary = entryNames.core;
  const defaultSetupBase = defaultPrimary === mcpName ? urls.setupBase : `${urls.origin}/${defaultPrimary}/mcp/setup`;
  const defaultScriptUrl = `${defaultSetupBase}/codex?with=${entryNames.workspace}`;
  const defaultCommand = `curl -fsSL '${defaultScriptUrl}' | sh`;
  const defaultHint = `Writes the ${defaultEntries} entry for your client. Needs sh + node 22+ on the client machine (PowerShell + node on Windows).`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>TDEI-MCP status</title>
<style>
:root { color-scheme: light dark; }
body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 0; padding: 24px; line-height: 1.5; }
main { max-width: 860px; margin: 0 auto; }
.card { border: 1px solid #8884; border-radius: 12px; padding: 16px 20px; margin: 16px 0; }
.dot { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 8px; vertical-align: baseline; }
.ok { background: #22a06b; } .bad { background: #d64545; } .pending { background: #c9a227; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #8883; font-size: 14px; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
pre { white-space: pre-wrap; word-break: break-all; padding: 12px; border: 1px solid #8884; border-radius: 8px; }
button { cursor: pointer; }
.muted { opacity: 0.75; font-size: 13px; }
.build-line { font-size: 13px; margin: -4px 0 14px; }
.build-line code { word-break: break-all; }
.step { margin: 20px 0 4px; font-size: 16px; }
.step-num { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 50%; background: #8883; font-size: 13px; margin-right: 8px; vertical-align: baseline; }
.cmd { position: relative; }
.cmd pre { padding-right: 52px; margin: 0; }
.copy-btn { position: absolute; top: 8px; right: 8px; width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; padding: 0; border-radius: 6px; border: 1px solid #8886; background: #fff; color: #606060; opacity: 0; transition: opacity 0.15s ease-in-out; }
@media (prefers-color-scheme: dark) { .copy-btn { background: #28282e; color: #b8b8c0; border-color: #555; } }
.cmd:hover .copy-btn, .cmd:focus-within .copy-btn, .copy-btn:focus-visible { opacity: 1; }
@media (hover: none) { .copy-btn { opacity: 1; } }
.copy-btn:hover { background: #ececee; }
@media (prefers-color-scheme: dark) { .copy-btn:hover { background: #3a3a42; } }
.copy-btn svg { width: 16px; height: 16px; display: block; }
.copy-btn .icon-check { display: none; }
.copy-btn.copied { opacity: 1; color: #22a06b; }
.copy-btn.copied .icon-check { display: block; }
.copy-btn.copied .icon-copy { display: none; }
.builder { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 12px 0; }
.builder label { display: block; font-size: 13px; font-weight: 600; }
.builder select { display: block; width: 100%; margin-top: 4px; padding: 8px 10px; font-size: 14px; border-radius: 8px; border: 1px solid #8886; background: inherit; color: inherit; }
.next ol { margin: 8px 0; padding-left: 22px; }
.next li { margin: 6px 0; }
</style>
</head>
<body>
<main>
<h1>TDEI-MCP</h1>
<p class="build-line">Deployed build: <code>${e(buildVersion)}</code></p>
<p class="muted">Streamable HTTP connector &mdash; live status + client install. MCP endpoint: <code>${e(urls.mcpUrl)}</code></p>

<section class="card" aria-label="Server status">
<h2><span id="dot" class="dot pending"></span>Server status <span id="ok" class="muted">checking&hellip;</span></h2>
<table>
<tbody id="rows"><tr><td>Loading <code>/health</code>&hellip;</td></tr>
</table>
<p class="muted">Auto-refreshes every 15s. Source: <code>${e(urls.healthUrl)}</code> &middot; <span id="updated"></span></p>
</section>

<section class="card" aria-label="Install">
<h2>Install on a client machine</h2>
<p class="muted">No tokens are written to disk. Three steps, about two minutes. ${e(copy.summary)}</p>

<h3 class="step"><span class="step-num">1</span>What to install</h3>
<div class="builder" role="group" aria-label="Environment and connectors">
<label>Environment
<select id="tdei-env">
<option value="dev">Development (dev)</option>
<option value="stage">Staging (stage)</option>
<option value="prod">Production (prod)</option>
</select>
</label>
<label>Connectors
<select id="tdei-spec">
<option value="both">Both: core + workspace (recommended)</option>
<option value="core">Core only</option>
<option value="workspace">Workspace only</option>
</select>
</label>
</div>

<h3 class="step"><span class="step-num">2</span>How to install</h3>
<div class="builder" role="group" aria-label="Install method">
<label>Method
<select id="tdei-method">
<option value="script">Per-client script (recommended)</option>
<option value="all">All clients (interactive)</option>
<option value="npx">Automatic with npx</option>
</select>
</label>
<label>Purpose
<select id="tdei-action">
<option value="install">Install (first-time setup)</option>
<option value="update">Update / reinstall (fixes most issues)</option>
<option value="uninstall">Remove (uninstall)</option>
</select>
</label>
<label data-client-only>Client / harness
<select id="tdei-harness">
<option value="codex">Codex</option>
<option value="opencode">OpenCode</option>
<option value="claude-cli">Claude Code</option>
<option value="claude-desktop">Claude Desktop</option>
<option value="vscode">VS Code</option>
<option value="cursor">Cursor</option>
<option value="zed">Zed</option>
<option value="other">Other / manual (Cline, Aider, …)</option>
</select>
</label>
<label data-script-only>Operating system
<select id="tdei-os">
<option value="sh">macOS / Linux</option>
<option value="ps1">Windows</option>
</select>
</label>
</div>

<h3 class="step"><span class="step-num">3</span>Run this command</h3>
<p class="muted">Copy and run it as-is on the client machine. Needs <code>node 22+</code> (<code>sh</code> on macOS / Linux, PowerShell on Windows).</p>
<div class="cmd" data-copy-wrap><button type="button" class="copy-btn" data-copy title="Copy" aria-label="Copy generated command">${copyIcons}</button><pre id="tdei-command">${e(defaultCommand)}</pre></div>
<p class="muted" id="tdei-hint">${e(defaultHint)}</p>

<h3>What happens next</h3>
<div class="next">
<ol>
<li><strong>Restart required.</strong> The client only picks up the new <code data-entry-name>${e(defaultEntries)}</code> entry on a full restart. Closing a chat window is not enough &mdash; quit the app fully, reopen it, then start a <strong>new</strong> chat/session.</li>
<li><strong>Sign in when asked.</strong> Ask your agent to use any TDEI tool (for example, <code>${e(copy.firstCall)}</code>). The first call starts the TDEI sign-in &mdash; approve the browser login and the call is retried. (Claude Code: run <code>/mcp</code> and authenticate this server if no prompt appears.)</li>
</ol>
<table>
<tbody>
<tr><th>Codex</th><td>Quit and reopen Codex, then new chat (run <code>/mcp</code> to verify <code data-entry-name>${e(defaultEntries)}</code>).</td></tr>
<tr><th>OpenCode</th><td>Quit and reopen OpenCode, then start a new session.</td></tr>
<tr><th>Claude Code</th><td>Exit Claude Code and start a new session (reloads <code>~/.claude.json</code>).</td></tr>
<tr><th>Claude Desktop</th><td>Fully quit with <code>Cmd+Q</code> (macOS) or <code>File &gt; Exit</code> (Windows), reopen it, then start a new chat.</td></tr>
<tr><th>VS Code</th><td><code>Cmd/Ctrl+Shift+P</code> &rarr; <code>Developer: Reload Window</code> (or quit + reopen).</td></tr>
<tr><th>Cursor</th><td>Quit and reopen Cursor, then start a new chat (open Cursor Settings &gt; MCP to verify <code data-entry-name>${e(defaultEntries)}</code>).</td></tr>
<tr><th>Zed</th><td>Save settings (Zed reloads automatically), then open the Agent panel and start a new thread.</td></tr>
</tbody>
</table>
</div>
</section>
</main>
<script>
async function copyTextFromButton(btn) {
  const wrap = btn.closest('[data-copy-wrap]');
  const el = wrap ? wrap.querySelector('code, pre') : null;
  const text = el ? el.innerText : '';
  if (!text) return;
  try {
    let done = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        done = true;
      } catch {
        done = false;
      }
    }
    if (!done) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const prevLabel = btn.getAttribute('aria-label') || 'Copy';
    btn.classList.add('copied');
    btn.setAttribute('aria-label', 'Copied');
    btn.title = 'Copied';
    setTimeout(() => { btn.classList.remove('copied'); btn.setAttribute('aria-label', prevLabel); btn.title = 'Copy'; }, 1500);
  } catch (err) {
    const prevLabel = btn.getAttribute('aria-label') || 'Copy';
    btn.setAttribute('aria-label', 'Failed to copy');
    btn.title = 'Failed';
    setTimeout(() => { btn.setAttribute('aria-label', prevLabel); btn.title = 'Copy'; }, 1500);
  }
}
document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', () => copyTextFromButton(btn));
});
const TDEI_ORIGIN = ${JSON.stringify(urls.origin).replace(/</g, "\\u003c")};
const TDEI_SETUP_BASE = ${JSON.stringify(urls.setupBase).replace(/</g, "\\u003c")};
const TDEI_MCP_NAME = ${JSON.stringify(mcpName).replace(/</g, "\\u003c")};
const TDEI_NPX_PREFIX = ${JSON.stringify(npxPrefix).replace(/</g, "\\u003c")};
const TDEI_DEFAULT_ENV = ${JSON.stringify(defaultEnv).replace(/</g, "\\u003c")};
const TDEI_SERVER_NAMES = ${JSON.stringify(SETUP_SERVER_NAMES).replace(/</g, "\\u003c")};
const TDEI_BUILD = ${JSON.stringify(buildVersion).replace(/</g, "\\u003c")};
function tdeiNames(env, spec) {
  const pair = TDEI_SERVER_NAMES[env] || TDEI_SERVER_NAMES[TDEI_DEFAULT_ENV];
  if (spec === 'core') return { primary: pair.core, extra: [] };
  if (spec === 'workspace') return { primary: pair.workspace, extra: [] };
  return { primary: pair.core, extra: [pair.workspace] };
}
function tdeiSetupBase(primary) {
  // This page knows its own setup path exactly; sibling environments follow
  // the conventional /<entry-name>/mcp layout on the same gateway.
  if (primary === TDEI_MCP_NAME) return TDEI_SETUP_BASE;
  return TDEI_ORIGIN + '/' + primary + '/mcp/setup';
}
function tdeiHint(method, action, entryNames) {
  if (method === 'npx') {
    if (action === 'uninstall') return 'Removes every tdei / tdei-* entry from the detected clients (all environments) and keeps all other servers. Only run this to uninstall.';
    if (action === 'update') return 'Re-run of the install for ' + entryNames + ': replaces only those entries, keeps every other entry. Restart the app afterwards.';
    return 'Installs ' + entryNames + '. Detects your MCP clients, shows what it will change, and asks before writing. Needs Node 22+.';
  }
  if (method === 'all') {
    if (action === 'update') return 'Prompts Y/n for each client (answer n to skip the ones you don\\'t use) and re-installs ' + entryNames + ' everywhere you confirm. Restart the apps afterwards, then start a new chat.';
    if (action === 'uninstall') return 'Prompts Y/n for each client and removes only the ' + entryNames + ' entries you confirm — every other MCP server entry is kept. Restart the apps afterwards.';
    return 'Prompts Y/n for each client (Codex, OpenCode, Claude Code, Claude Desktop, VS Code, Cursor) — answer n to skip the ones you don\\'t use. Installs ' + entryNames + ' everywhere you confirm. Needs sh + node 22+ on the client machine (PowerShell + node on Windows).';
  }
  if (action === 'update') return 'Safe to re-run — replaces only the ' + entryNames + ' entry, keeps every other entry. Run it, restart the app, start a new chat.';
  if (action === 'uninstall') return 'Removes only the ' + entryNames + ' entry — every other MCP server entry is kept. Restart the app afterwards.';
  return 'Writes the ' + entryNames + ' entry for your client. Needs sh + node 22+ on the client machine (PowerShell + node on Windows).';
}
function tdeiQuote(url) {
  return url.indexOf('?') === -1 ? url : "'" + url + "'";
}
function tdeiBuildCommand() {
  const env = document.getElementById('tdei-env').value;
  const spec = document.getElementById('tdei-spec').value;
  const method = document.getElementById('tdei-method').value;
  const action = document.getElementById('tdei-action').value;
  const client = document.getElementById('tdei-harness').value;
  const os = document.getElementById('tdei-os').value;
  const names = tdeiNames(env, spec);
  const entryNames = spec === 'both' ? names.primary + ', ' + names.extra.join(', ') : names.primary;
  let cmd;
  if (method === 'npx') {
    cmd = action === 'uninstall'
      ? TDEI_NPX_PREFIX + ' cleanup'
      : TDEI_NPX_PREFIX + ' --env ' + env + (spec === 'both' ? '' : ' --profile ' + spec) + ' --gateway ' + TDEI_ORIGIN;
  } else {
    const setupBase = tdeiSetupBase(names.primary);
    const who = method === 'all' ? 'all' : client;
    const scriptPath = action === 'install' ? who : action + '/' + who;
    const withQuery = names.extra.length > 0 ? '?with=' + names.extra.join(',') : '';
    const url = setupBase + '/' + scriptPath + withQuery;
    cmd = os === 'ps1'
      ? 'Set-ExecutionPolicy Bypass -Scope Process -Force; irm ' + tdeiQuote(setupBase + '/' + scriptPath + '.ps1' + withQuery) + ' | iex'
      : 'curl -fsSL ' + tdeiQuote(url) + ' | sh';
  }
  document.getElementById('tdei-command').textContent = cmd;
  document.getElementById('tdei-hint').textContent = tdeiHint(method, action, entryNames);
  document.querySelectorAll('[data-entry-name]').forEach((el) => { el.textContent = entryNames; });
  const showClient = method === 'script';
  document.querySelectorAll('[data-client-only]').forEach((el) => { el.style.display = showClient ? '' : 'none'; });
  const showShell = method !== 'npx';
  document.querySelectorAll('[data-script-only]').forEach((el) => { el.style.display = showShell ? '' : 'none'; });
}
document.getElementById('tdei-env').value = TDEI_DEFAULT_ENV;
['tdei-env', 'tdei-spec', 'tdei-method', 'tdei-harness', 'tdei-os', 'tdei-action'].forEach((id) => {
  document.getElementById(id).addEventListener('change', tdeiBuildCommand);
});
tdeiBuildCommand();
async function load() {
  const dot = document.getElementById('dot');
  const ok = document.getElementById('ok');
  const rows = document.getElementById('rows');
  const updated = document.getElementById('updated');
  try {
    const res = await fetch('/health', { cache: 'no-store' });
    const h = await res.json();
    const good = !!h.ok;
    dot.className = 'dot ' + (good ? 'ok' : 'bad');
    ok.textContent = h.ok ? 'healthy' : 'needs attention';
    const row = (k, v) => '<tr><th>' + k + '</th><td><code>' + String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</code></td></tr>';
    // Live value from /health; falls back to the server-baked version when the
    // health payload has no build block (older build).
    const b = h.build || {};
    const build = b.version ? b.version + (b.sha && b.sha !== 'unknown' ? '+' + b.sha : '') : TDEI_BUILD;
    rows.innerHTML =
      row('build', build) +
      row('auth', (h.auth && h.auth.state) || 'unknown') +
      row('openapi.loaded', h.openapi && h.openapi.loaded) +
      row('spec', (h.spec && h.spec.url || '') + ' reachable=' + (h.spec && h.spec.reachable) + (h.spec && h.spec.latencyMs != null ? ' ' + h.spec.latencyMs + 'ms' : '')) +
      row('callback', (h.callback && h.callback.url || '') + ' portFree=' + (h.callback && h.callback.portFree)) +
      row('config', JSON.stringify(h.config || {}));
    updated.textContent = 'updated ' + new Date().toLocaleTimeString();
  } catch (err) {
    dot.className = 'dot bad';
    ok.textContent = 'unreachable';
    rows.innerHTML = '<tr><td>Could not fetch /health: ' + String(err).replace(/</g,'&lt;') + '</td></tr>';
  }
}
load();
setInterval(load, 15000);
</script>
</body>
</html>
`;
}
