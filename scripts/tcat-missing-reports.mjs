// First N datasets (by name) without a TCAT quality report -> CSV.
// Run: node scripts/tcat-missing-reports.mjs   (prompts for your TDEI prod login)
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

const API = process.env.TDEI_API_URL || "https://api.tdei.us";
const GROUP = "be4c56a7-1710-486e-b8fc-171641e1a677"; // TCAT_WSP_2025_DataRefresh_PG
const LIMIT = 50;
const OUT = "tcat_missing_quality_report.csv";

function ask(question, hidden = false) {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
    muted = hidden;
  });
}

async function call(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const username = (await ask("TDEI username: ")).trim();
const password = await ask("TDEI password: ", true);
const { access_token } = await call(`${API}/api/v1/authenticate`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username, password }),
});
if (!access_token) throw new Error("Login returned no access_token");

const newer = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const latest = new Map(); // service + name -> newest version
let scanned = 0;
for (let page = 1; page <= 200; page++) {
  const query = new URLSearchParams({
    tdei_project_group_id: GROUP,
    status: "All",
    sort_field: "uploaded_timestamp",
    sort_order: "desc",
    page_no: String(page),
    page_size: "50",
  });
  const items = await call(`${API}/api/v1/datasets?${query}`, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!Array.isArray(items)) throw new Error("Unexpected response: not a list");
  for (const d of items) {
    const detail = d.metadata?.dataset_detail ?? {};
    const custom = detail.custom_metadata ?? {};
    const row = {
      name: String(d.name ?? d.dataset_name ?? detail.name ?? d.tdei_dataset_id),
      version: String(detail.version ?? d.version ?? ""),
      tdei_dataset_id: String(d.tdei_dataset_id ?? d.id ?? ""),
      status: String(d.status ?? ""),
      uploaded: String(d.uploaded_timestamp ?? d.uploaded_on ?? d.created_at ?? ""),
      hasReport: Boolean(custom.tcat_quality_report_url_pdf || custom.tcat_quality_report_url_html),
    };
    const service = d.tdei_service_id ?? d.service?.tdei_service_id ?? d.service?.name ?? d.service_name ?? "";
    const key = `${service}\0${row.name}`;
    const prev = latest.get(key);
    const diff = prev
      ? newer.compare(row.version, prev.version) || Date.parse(row.uploaded) - Date.parse(prev.uploaded)
      : 1;
    if (diff > 0) latest.set(key, row);
  }
  scanned += items.length;
  process.stdout.write(`\rscanned ${scanned} records`);
  if (items.length < 50) break;
}

const missing = [...latest.values()].filter((r) => !r.hasReport).sort((a, b) => newer.compare(a.name, b.name));
const columns = ["name", "version", "tdei_dataset_id", "status", "uploaded"];
const cell = (v) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const rows = missing.slice(0, LIMIT).map((r) => columns.map((c) => cell(r[c])).join(","));
writeFileSync(OUT, [columns.join(","), ...rows].join("\n") + "\n");
console.log(`\n${latest.size} unique datasets, ${missing.length} without a report; wrote ${rows.length} to ${OUT}`);
