import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CliError, EXIT } from "./errors.js";

export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  /** The only gateway these tokens may be sent to. */
  gateway: string;
}

export const tokenPath = (home: string, name: string): string => join(home, ".tdei", "cli", `${name}.json`);

/** Undefined when there is no usable file; throws when others can read it. */
export function readTokens(home: string, name: string): StoredTokens | undefined {
  const path = tokenPath(home, name);
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return undefined;
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new CliError(
      EXIT.auth,
      `Unsafe permissions on ${path}. Delete it and run \`tdei auth login\` again (it must be readable by you only).`,
    );
  }
  try {
    const tokens = JSON.parse(readFileSync(path, "utf-8")) as StoredTokens;
    return typeof tokens.accessToken === "string" && typeof tokens.gateway === "string" ? tokens : undefined;
  } catch {
    return undefined;
  }
}

export function writeTokens(home: string, name: string, tokens: StoredTokens): void {
  const path = tokenPath(home, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(tokens), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function deleteTokens(home: string, name: string): void {
  rmSync(tokenPath(home, name), { force: true });
}
