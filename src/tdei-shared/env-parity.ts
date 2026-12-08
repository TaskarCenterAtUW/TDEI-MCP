/**
 * Dev/stage/prod parity for an OpenAPI backend: which operations (`METHOD path`) exist in each environment,
 * and which differences are known and allowed. Pure functions so they can be tested without a network;
 * `scripts/check-env-parity.ts` feeds them the live specs.
 */

export type EnvironmentName = "dev" | "stage" | "prod";

export interface AllowedDifference {
  backend: string;
  /** `METHOD /path` exactly as in the spec. */
  operation: string;
  tool?: string;
  /** Environments where the operation exists; it must be absent from the others. */
  presentIn: EnvironmentName[];
  reason: string;
}

export interface ParityFinding {
  operation: string;
  presentIn: EnvironmentName[];
  missingIn: EnvironmentName[];
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

/** `METHOD path` for every operation in an OpenAPI/Swagger document. */
export function operationKeys(spec: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>;
  for (const [path, item] of Object.entries(paths)) {
    for (const method of Object.keys(item ?? {})) {
      if (METHODS.has(method)) keys.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return keys;
}

/** Operations present in some but not all of the given environments. */
export function findDrift(specs: Partial<Record<EnvironmentName, Record<string, unknown>>>): ParityFinding[] {
  const environments = Object.keys(specs) as EnvironmentName[];
  const keysByEnv = new Map(environments.map((env) => [env, operationKeys(specs[env]!)]));
  const all = new Set([...keysByEnv.values()].flatMap((keys) => [...keys]));
  const findings: ParityFinding[] = [];
  for (const operation of [...all].sort()) {
    const presentIn = environments.filter((env) => keysByEnv.get(env)!.has(operation));
    if (presentIn.length !== environments.length) {
      findings.push({
        operation,
        presentIn,
        missingIn: environments.filter((env) => !presentIn.includes(env)),
      });
    }
  }
  return findings;
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item) => b.includes(item));

export interface ParityReport {
  /** Drift nobody has approved: this is what fails the check. */
  unexpected: ParityFinding[];
  /** Allowed entries that no longer match reality (deployed everywhere, or present in different environments). */
  stale: AllowedDifference[];
}

/** Compare the live drift of one backend with the allowed-differences file. */
export function checkParity(
  backend: string,
  findings: readonly ParityFinding[],
  allowed: readonly AllowedDifference[],
): ParityReport {
  const mine = allowed.filter((entry) => entry.backend === backend);
  const unexpected = findings.filter(
    (finding) =>
      !mine.some((entry) => entry.operation === finding.operation && sameSet(entry.presentIn, finding.presentIn)),
  );
  const stale = mine.filter(
    (entry) =>
      !findings.some((finding) => finding.operation === entry.operation && sameSet(entry.presentIn, finding.presentIn)),
  );
  return { unexpected, stale };
}
