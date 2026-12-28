/**
 * Client-side execution of the TCAT QA/QC report inventory: the gateway only
 * builds a command, and the caller's machine pages the datasets API, filters
 * and writes a CSV. Nothing is scanned or held in the server's memory.
 *
 * The selection rules here must match getTcatQaReports (latest version per
 * name and service, report filter, upload cutoff).
 */
import type { DataType, DatasetStatus, TcatQaReportFilter } from "./types.js";

export interface TcatClientScanConfig {
  apiUrl: string;
  projectGroupId: string;
  serviceId?: string;
  dataType: DataType;
  status: DatasetStatus;
  latestPerName: boolean;
  reportFilter: TcatQaReportFilter;
  nameContains?: string;
  /** Epoch milliseconds; records uploaded before this are dropped. */
  cutoffMs?: number;
  /** Unset writes every matching row. */
  limit?: number;
  outputPath: string;
}

/** Literal shell reference used when the server holds no token for the caller. */
const TOKEN_REFERENCE = "$TDEI_TOKEN";
const HEREDOC = "TDEI_TCAT_SCAN";

// Runs under Node 18+. No backticks or template placeholders: it is embedded verbatim.
const SCRIPT = String.raw`
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const token = process.env.TDEI_TOKEN;
if (!token) throw new Error("TDEI_TOKEN is empty: sign in, then ask for a new command");

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const text = (...values) => {
  for (const value of values) {
    if (typeof value === "number") return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

const latest = new Map();
const all = [];
let scanned = 0;
for (let page = 1; page <= 200; page++) {
  const query = new URLSearchParams({
    tdei_project_group_id: config.projectGroupId,
    data_type: config.dataType,
    status: config.status,
    sort_field: "uploaded_timestamp",
    sort_order: "desc",
    page_no: String(page),
    page_size: "50",
  });
  if (config.serviceId) query.set("tdei_service_id", config.serviceId);
  const response = await fetch(config.apiUrl + "/api/v1/datasets?" + query, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error("datasets page " + page + " failed with HTTP " + response.status);
  const batch = await response.json();
  if (!Array.isArray(batch)) throw new Error("datasets page " + page + " was not a list");
  scanned += batch.length;

  let newest = -Infinity;
  for (const dataset of batch) {
    const detail = dataset.metadata?.dataset_detail ?? {};
    const custom = detail.custom_metadata ?? {};
    const uploaded = text(dataset.uploaded_timestamp, dataset.uploaded_on, dataset.created_at);
    const uploadedMs = Date.parse(uploaded);
    if (uploadedMs > newest) newest = uploadedMs;
    if (config.cutoffMs !== undefined && !(uploadedMs >= config.cutoffMs)) continue;
    const id = text(dataset.tdei_dataset_id, dataset.tdeiDatasetId, dataset.id);
    const row = {
      name: text(dataset.name, dataset.dataset_name, detail.name, id),
      version: text(detail.version, dataset.version),
      tdei_dataset_id: id,
      status: text(dataset.status),
      uploaded,
      uploadedMs: uploadedMs || 0,
      report_pdf: text(custom.tcat_quality_report_url_pdf),
      report_html: text(custom.tcat_quality_report_url_html),
      report_code: text(custom.tcat_quality_report_code),
    };
    if (!config.latestPerName) {
      all.push(row);
      continue;
    }
    const service = config.serviceId ?? text(dataset.tdei_service_id, dataset.service, dataset.service_name);
    const key = service + "\0" + row.name;
    const previous = latest.get(key);
    const newer =
      !previous ||
      (order.compare(row.version, previous.version) ||
        row.uploadedMs - previous.uploadedMs ||
        row.tdei_dataset_id.localeCompare(previous.tdei_dataset_id)) > 0;
    if (newer) latest.set(key, row);
  }
  if (batch.length < 50) break;
  if (config.cutoffMs !== undefined && newest < config.cutoffMs) break;
  if (page === 200) console.error("Stopped at the 200-page cap: the result is incomplete.");
}

const needle = config.nameContains?.toLowerCase();
const hasReport = (row) => Boolean(row.report_pdf || row.report_html);
const rows = (config.latestPerName ? [...latest.values()] : all)
  .filter((row) => !needle || row.name.toLowerCase().includes(needle))
  .filter((row) => config.reportFilter === "all" || hasReport(row) === (config.reportFilter === "with_reports"))
  .sort((a, b) => order.compare(a.name, b.name) || order.compare(a.version, b.version));
const shown = config.limit === undefined ? rows : rows.slice(0, config.limit);

const columns = ["name", "version", "tdei_dataset_id", "status", "uploaded"];
if (config.reportFilter !== "missing_reports") columns.push("report_pdf", "report_html", "report_code");
const cell = (value) => (/[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value);
const lines = [columns.join(","), ...shown.map((row) => columns.map((column) => cell(row[column])).join(","))];
const target = resolve(config.outputPath.replace(/^(~|\$HOME)(?=\/|$)/, homedir()));
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, lines.join("\n") + "\n");
console.log(
  "Scanned " + scanned + " records; " + rows.length + " matched; wrote " + shown.length + " rows to " + target,
);
`;

export function buildTcatClientScanCommand(config: TcatClientScanConfig, bearer: string | undefined): string {
  // A token is only inlined when it cannot break out of single quotes.
  const token = bearer && /^[A-Za-z0-9._~+/=-]+$/.test(bearer) ? `'${bearer}'` : `"${TOKEN_REFERENCE}"`;
  // JSON escapes newlines, so no config value can end the quoted heredoc.
  return [
    `TDEI_TOKEN=${token} node --input-type=module - <<'${HEREDOC}'`,
    `const config = ${JSON.stringify(config)};`,
    SCRIPT.trim(),
    HEREDOC,
  ].join("\n");
}
