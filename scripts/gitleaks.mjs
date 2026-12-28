// Runs a pinned gitleaks: `node scripts/gitleaks.mjs <gitleaks args>`.
// There is no official npm package, so the official release is downloaded on
// first use, checked against the SHA-256 below and cached in node_modules.
// To upgrade, change VERSION and copy the hashes from the release's
// gitleaks_<version>_checksums.txt.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "8.30.1";
const SHA256 = {
  "darwin_arm64.tar.gz": "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
  "darwin_x64.tar.gz": "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
  "linux_arm64.tar.gz": "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
  "linux_x64.tar.gz": "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  "windows_arm64.zip": "b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f",
  "windows_x64.zip": "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
};

const windows = process.platform === "win32";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = join(root, "node_modules", ".cache", "gitleaks");
const binary = join(cache, `gitleaks-${VERSION}-${process.platform}-${process.arch}${windows ? ".exe" : ""}`);

async function install() {
  const asset = `${windows ? "windows" : process.platform}_${process.arch}${windows ? ".zip" : ".tar.gz"}`;
  const expected = SHA256[asset];
  if (!expected) throw new Error(`no pinned build for ${process.platform} ${process.arch}`);
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_${asset}`;
  console.error(`[gitleaks] downloading v${VERSION} (first use only)`);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`download failed with HTTP ${response.status}: ${url}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${url}: expected ${expected}, got ${actual}`);

  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, "tmp-"));
  try {
    writeFileSync(join(work, "archive"), archive);
    // Windows' own tar reads zip files; the one in Git Bash does not.
    const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const member = windows ? "gitleaks.exe" : "gitleaks";
    const result = spawnSync(tar, ["-xf", "archive", member], { cwd: work, stdio: "inherit" });
    if (result.status !== 0) throw new Error("could not unpack the download");
    renameSync(join(work, member), binary);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  if (!existsSync(binary)) await install();
} catch (error) {
  console.error(`[gitleaks] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const result = spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
if (result.error) console.error(`[gitleaks] ${result.error.message}`);
process.exit(result.status ?? 1);
