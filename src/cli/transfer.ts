import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { METADATA_FIELD, STATUS_FORMAT, type TransferPlan } from "./curl-command.js";

export type SpawnLike = typeof spawn;

export interface TransferOutcome {
  ok: boolean;
  httpStatus: number;
  path?: string;
  body?: string;
}

/**
 * Runs curl directly (no shell) with the CLI's own token. The token goes in a
 * private header file, so it never shows in the process list. A download is
 * written beside its target and moved into place only when curl succeeds.
 */
export async function runTransfer(
  plan: TransferPlan,
  token: string,
  spawnImpl: SpawnLike = spawn,
): Promise<TransferOutcome> {
  const secrets = mkdtempSync(join(tmpdir(), "tdei-curl-"));
  const partial = plan.outputPath ? `${plan.outputPath}.${process.pid}.part` : undefined;
  try {
    const header = join(secrets, "header");
    writeFileSync(header, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
    // Only a loopback test fake is ever http.
    const protocols = plan.url.protocol === "http:" ? "=http,https" : "=https";
    // -q first: ignore any .curlrc. --globoff: brackets in a URL are literal.
    const args = ["-q", "--globoff", "-sS", "--fail-with-body", "-w", STATUS_FORMAT];
    args.push("--proto", protocols, "--proto-redir", protocols, "-H", `@${header}`);
    if (partial) {
      args.push("-L", "--create-dirs", "-o", partial);
    } else {
      args.push("-X", "POST");
      for (const upload of plan.uploads) args.push("-F", `${upload.field}=@${upload.path}`);
      if (plan.metadata !== undefined) args.push("-F", METADATA_FIELD);
    }
    args.push(plan.url.toString());

    const { code, stdout, stderr } = await run(spawnImpl, args, plan.metadata ?? "");
    const status = /\nHTTP_STATUS:(\d{3})\n?$/.exec(stdout);
    let body = (status ? stdout.slice(0, status.index) : stdout).trim();
    if (partial && plan.outputPath) {
      if (code === 0) renameSync(partial, plan.outputPath);
      else body = errorBody(partial) || body;
    }
    body ||= stderr.trim();
    return {
      ok: code === 0,
      httpStatus: Number(status?.[1] ?? 0),
      ...(plan.outputPath && code === 0 ? { path: plan.outputPath } : {}),
      ...(body ? { body } : {}),
    };
  } finally {
    rmSync(secrets, { recursive: true, force: true });
    if (partial) rmSync(partial, { force: true });
  }
}

function errorBody(path: string): string {
  try {
    return statSync(path).size > 64_000 ? "" : readFileSync(path, "utf-8").trim();
  } catch {
    return "";
  }
}

function run(spawnImpl: SpawnLike, args: string[], input: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawnImpl("curl", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}
