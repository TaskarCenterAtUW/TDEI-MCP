import { resolveTdeiEnvironment, type TdeiEnvironment } from "../tdei-shared/web-ui-handoffs.js";

/**
 * Workspace operations that exist in the dev backend but are not deployed to stage or production yet (found by
 * diffing the three OpenAPI specs; see docs/env-parity/allowed-differences.json). check_workspace_create and
 * get_fixmes used to be listed here and are now deployed everywhere. On stage and prod a pending operation is
 * simply not discovered, so the model must be told why it is missing instead of searching for it or blaming the
 * connection.
 */
const WORKSPACE_PENDING_FEATURES: ReadonlyArray<{ operation: string; label: string }> = [
  { operation: "get_team_invite", label: "the team invite preview (get_team_invite)" },
];

function labels(): string {
  return WORKSPACE_PENDING_FEATURES.map((feature) => feature.label).join(" and ");
}

/** Text for the server instructions and create_workspace: what is missing here and why. */
export function pendingFeaturesNote(environment: TdeiEnvironment = resolveTdeiEnvironment()): string {
  if (environment === "dev") {
    return (
      `Under testing: ${labels()} is available on this dev server but is not deployed to stage or production yet; ` +
      "tell the user that if they plan to rely on it elsewhere, and that it will be available there once deployed."
    );
  }
  return (
    `Not yet available on ${environment}: ${labels()} is under testing on the dev Workspaces server and will be available once it is deployed. ` +
    "If the user asks for it, say exactly that; do not search for a substitute, do not call it a connection problem, and continue without it (the team join code still comes from get_team_join_link)."
  );
}

/** Per-tool banner for the pending operations that are discovered on dev only. */
export function pendingToolBanner(environment: TdeiEnvironment = resolveTdeiEnvironment()): string {
  return environment === "dev"
    ? "Under testing: available on dev only for now, not yet deployed to stage or production; behavior may change before release."
    : "Under testing; not yet deployed to this environment.";
}
