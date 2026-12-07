import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli, type CliDeps } from "../../src/cli/main.js";
import { resolveTarget } from "../../src/cli/targets.js";

/** Runs the CLI in-process against a test server and captures its output. */
export async function cli(
  argv: string[],
  options: { url?: string; env?: NodeJS.ProcessEnv; home?: string; deps?: Partial<CliDeps> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const url = options.url;
  const code = await runCli(argv, {
    env: { ...(url ? { TDEI_MCP_URL: url } : {}), ...options.env },
    home: options.home ?? mkdtempSync(join(tmpdir(), "tdei-cli-home-")),
    cwd: process.cwd(),
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    // The test server has no gateway path prefix.
    resolveTarget: (env, server, base) => ({ ...resolveTarget(env, server, base), mcpUrl: `${base}/mcp` }),
    ...options.deps,
  });
  return { code, stdout, stderr };
}
