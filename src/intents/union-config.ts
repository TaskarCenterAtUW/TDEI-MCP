/**
 * Client-side checks for the `config` of the OSW union (API 5.0). The API
 * validates everything and answers 400 with the exact rule and field; these
 * checks only catch the mistakes worth failing fast on (removed 4.x fields,
 * unknown sections, the documented size limits) with the same wording.
 */

export const UNION_CONFIG_SECTIONS = ["snap", "dedup", "connect", "extensions"] as const;
const RULE_STAGES = ["snap", "dedup", "connect"] as const;
const MAX_RULES_PER_STAGE = 15;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_DISTANCE_METRES = 5;

/** 4.x parameters the API no longer accepts, with where their settings live now. */
export const REMOVED_UNION_FIELDS: Readonly<Record<string, string>> = {
  proximity:
    "'proximity' is no longer supported: union 5.0 takes its settings in 'config' (sections snap, dedup, connect, extensions). " +
    'For the old behaviour set each of snap, dedup and connect to {"mode": "default", "proximity": p}, and extensions to {"mode": "default", "points": {"proximity": p}, "lines": {"proximity": p}}.',
  entityFilters:
    "'entityFilters' (entity_filters) is no longer supported: union 5.0 takes custom snap, dedup and connect rules that name the types in 'config'.",
  entity_filters:
    "'entity_filters' is no longer supported: union 5.0 takes custom snap, dedup and connect rules that name the types in 'config'.",
};

/** Message for the first removed field present, or undefined. */
export function removedUnionFieldMessage(input: Record<string, unknown>): string | undefined {
  for (const [field, message] of Object.entries(REMOVED_UNION_FIELDS)) {
    if (input[field] !== undefined) return message;
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkDistances(node: unknown, path: string, problems: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => checkDistances(item, `${path}[${index}]`, problems));
    return;
  }
  if (!isObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "proximity" || key === "others") {
      if (typeof value !== "number" || value < 0 || value > MAX_DISTANCE_METRES) {
        problems.push(`${path}.${key}: must be a distance in metres from 0 to ${MAX_DISTANCE_METRES}`);
      }
    } else {
      checkDistances(value, `${path}.${key}`, problems);
    }
  }
}

/** Problems found in a union `config`; empty when it looks acceptable. */
export function validateUnionConfig(config: unknown): string[] {
  if (!isObject(config)) return ["config must be an object with sections snap, dedup, connect and/or extensions"];
  const problems: string[] = [];
  const allowed: readonly string[] = UNION_CONFIG_SECTIONS;
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) {
      problems.push(`Invalid config: unknown section '${key}'. Allowed sections: ${allowed.join(", ")}`);
    }
  }
  if (JSON.stringify(config).length > MAX_CONFIG_BYTES) problems.push("config is larger than 64 KB");
  for (const stage of RULE_STAGES) {
    const section = config[stage];
    const rules = isObject(section) ? section.rules : undefined;
    if (Array.isArray(rules) && rules.length > MAX_RULES_PER_STAGE) {
      problems.push(`config.${stage}.rules: at most ${MAX_RULES_PER_STAGE} rules per stage (got ${rules.length})`);
    }
  }
  checkDistances(config, "config", problems);
  return problems;
}
