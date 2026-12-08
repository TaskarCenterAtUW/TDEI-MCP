import type { McpServer } from "@modelcontextprotocol/server";

import { openApiMcpClient } from "../tdei-shared/openapi-provider.js";
import type { EndpointFilter } from "../config-file.js";
import {
  ALLOW_ALL_ENDPOINTS,
  registerOpenApiToolsForProfile,
  type TdeiOpenApiToolCall,
  type TdeiOpenApiToolClient,
  type TdeiOpenApiToolRegistrationResult,
} from "../tdei-shared/register-openapi-tools.js";
import { isToolAllowed } from "../config-file.js";
import { EXPORT_WORKSPACE_TOOL, registerExportWorkspaceTool } from "./export-tool.js";
import { augmentWorkspaceToolDescription } from "./tool-instructions.js";

/** Operations that are protocol plumbing, not user capabilities (health, OSM capabilities, catch-all proxy). */
const WORKSPACE_PLUMBING_OPERATIONS = /^(health_check_|root__get|capabilities_|catch_all_)/;

/**
 * Workspace operations that are not GET but only check or preview and never write. They are advertised with
 * `readOnlyHint` so a client can run them without approval. Verified against the Workspaces spec:
 * check_workspace_name and check_workspace_create answer a yes/no, validate_tasks validates a boundary
 * FeatureCollection, generate_grid is documented "preview, does NOT persist" (the client commits with save_tasks).
 * GET checks such as validate_project_name are read-only already. Anything that creates a job or writes
 * (save_tasks, create_*, reset_*, resolve_changeset) is deliberately absent.
 */
export const WORKSPACE_READ_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
  "check_workspace_name",
  "check_workspace_create",
  "validate_tasks",
  "generate_grid",
]);

/** Register the TDEI Workspace (ws-backend) OpenAPI operations. There are no semantic tools to dedupe against. */
export async function registerTdeiWorkspaceOpenApiTools(
  server: McpServer,
  client: TdeiOpenApiToolClient = openApiMcpClient,
  filter: EndpointFilter = ALLOW_ALL_ENDPOINTS,
  onCall?: TdeiOpenApiToolCall,
): Promise<TdeiOpenApiToolRegistrationResult> {
  const result = await registerOpenApiToolsForProfile(server, client, filter, onCall, {
    label: "workspace",
    augmentDescription: augmentWorkspaceToolDescription,
    readOnlyOperations: WORKSPACE_READ_ONLY_OPERATIONS,
    catalogHidden: (name, f) =>
      WORKSPACE_PLUMBING_OPERATIONS.test(name) && !(f.mode === "allow" && f.allow.includes(name)),
  });
  // Export has no backend operation, so it is not in the OpenAPI spec; a real tool makes it discoverable by name.
  if (isToolAllowed(EXPORT_WORKSPACE_TOOL, filter, [])) {
    registerExportWorkspaceTool(server);
    return { ...result, registered: result.registered + 1 };
  }
  return result;
}
