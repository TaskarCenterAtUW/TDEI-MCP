import type { RoleRow } from "./roles.js";

export interface AdminSummary {
  totals: { calls: number; errors: number; logins: number; users: number };
  perTool: Array<{ tool: string; calls: number; errors: number; users: number }>;
  topPerTool: Array<{ tool: string; users: Array<{ email: string; calls: number }> }>;
  topOverall: Array<{ email: string; calls: number }>;
  userTools: Array<{ email: string; tool: string; calls: number }>;
  perClient: Array<{ client: string; calls: number; users: number }>;
  clientTool: Array<{ client: string; tool: string; calls: number }>;
  loginsOverTime: Array<{ day: string; logins: number }>;
  loginsPerUser: Array<{ email: string; logins: number; lastLogin: string | null }>;
}

export interface AdminPageInput {
  summary: AdminSummary;
  filter: { env: string; profile?: string | undefined; from: string; to: string };
  adminBase: string;
  email: string;
  canManageRoles: boolean;
  roles: RoleRow[];
  notice?: string | undefined;
}

const MAX_ROWS = 500;

function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function table(headers: string[], rows: unknown[][], empty = "No data in this range."): string {
  if (rows.length === 0) return `<p class="muted">${esc(empty)}</p>`;
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join("");
  const body = rows
    .slice(0, MAX_ROWS)
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`)
    .join("");
  const more =
    rows.length > MAX_ROWS ? `<p class="muted">Showing the first ${MAX_ROWS} of ${rows.length} rows.</p>` : "";
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

const STYLE = `body{font:14px system-ui,sans-serif;margin:2rem;color:#1b1b1f;background:#fafafa}h1{font-size:1.4rem}h2{margin-top:2rem;font-size:1.1rem}
table{border-collapse:collapse;margin:.5rem 0}th,td{border:1px solid #d6d6dc;padding:.3rem .6rem;text-align:left}th{background:#eeeef2}
.muted{color:#666}.cards span{display:inline-block;margin-right:1.5rem}form.inline{display:inline}label{margin-right:.8rem}input,select{margin-left:.3rem}
.notice{background:#e8f4ea;border:1px solid #9bc9a2;padding:.4rem .8rem;display:inline-block}`;

/** Server-rendered admin page. Every dynamic value goes through `esc`; the page runs no script. */
export function renderAdminPage(input: AdminPageInput): string {
  const { summary: s, filter: f } = input;
  const envOptions = ["dev", "stage", "prod", "all"]
    .map(
      (e) => `<option value="${e}"${e === f.env ? " selected" : ""}>${e === "all" ? "all environments" : e}</option>`,
    )
    .join("");
  const profileOptions = ["", "core", "workspace"]
    .map((p) => `<option value="${p}"${p === (f.profile ?? "") ? " selected" : ""}>${p || "all profiles"}</option>`)
    .join("");
  const perToolTop = s.topPerTool
    .map(
      (t) =>
        `<h3>${esc(t.tool)}</h3>${table(
          ["#", "User", "Calls"],
          t.users.map((u, i) => [i + 1, u.email, u.calls]),
        )}`,
    )
    .join("");
  const roles = input.canManageRoles
    ? `<h2>Roles</h2>${table(
        ["User", "Role", "Environment", "Granted by", "Granted at"],
        input.roles.map((r) => [r.email, r.role, r.env === "*" ? "all" : r.env, r.grantedBy, r.grantedAt]),
      )}
      <form method="post" action="${esc(input.adminBase)}/api/roles/grant"><strong>Grant admin</strong>
        <label>Email<input name="email" type="email" required></label>
        <label>Environment<select name="env"><option value="dev">dev</option><option value="stage">stage</option><option value="prod">prod</option><option value="*">all</option></select></label>
        <button>Grant</button></form>
      <form method="post" action="${esc(input.adminBase)}/api/roles/revoke"><strong>Revoke admin</strong>
        <label>Email<input name="email" type="email" required></label>
        <label>Environment<select name="env"><option value="dev">dev</option><option value="stage">stage</option><option value="prod">prod</option><option value="*">all</option></select></label>
        <button>Revoke</button></form>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TDEI MCP usage</title><style>${STYLE}</style></head><body>
<h1>TDEI MCP usage</h1>
<p class="muted">Signed in as ${esc(input.email)}. Counts only: no arguments or results are stored.</p>
${input.notice ? `<p class="notice">${esc(input.notice)}</p>` : ""}
<form method="get" action="${esc(input.adminBase)}">
  <label>Environment<select name="env">${envOptions}</select></label>
  <label>Profile<select name="profile">${profileOptions}</select></label>
  <label>From<input name="from" type="date" value="${esc(f.from)}"></label>
  <label>To<input name="to" type="date" value="${esc(f.to)}"></label>
  <button>Apply</button>
</form>
<p class="cards"><span><strong>${s.totals.calls}</strong> calls</span><span><strong>${s.totals.errors}</strong> errors</span><span><strong>${s.totals.users}</strong> users</span><span><strong>${s.totals.logins}</strong> logins</span></p>
<h2>Calls per tool</h2>${table(
    ["Tool", "Calls", "Errors", "Users"],
    s.perTool.map((t) => [t.tool, t.calls, t.errors, t.users]),
  )}
<h2>Top 10 users overall</h2>${table(
    ["#", "User", "Calls"],
    s.topOverall.map((u, i) => [i + 1, u.email, u.calls]),
  )}
<h2>Top 10 users per tool</h2>${perToolTop || '<p class="muted">No data in this range.</p>'}
<h2>Calls per user per tool</h2>${table(
    ["User", "Tool", "Calls"],
    s.userTools.map((u) => [u.email, u.tool, u.calls]),
  )}
<h2>Clients</h2>${table(
    ["Client", "Calls", "Users"],
    s.perClient.map((c) => [c.client, c.calls, c.users]),
  )}
<h2>Client by tool</h2>${table(
    ["Client", "Tool", "Calls"],
    s.clientTool.map((c) => [c.client, c.tool, c.calls]),
  )}
<h2>Logins</h2>${table(
    ["Day", "Logins"],
    s.loginsOverTime.map((l) => [l.day, l.logins]),
  )}
${table(
  ["User", "Logins", "Last login"],
  s.loginsPerUser.map((l) => [l.email, l.logins, l.lastLogin ?? ""]),
)}
${roles}
</body></html>`;
}
