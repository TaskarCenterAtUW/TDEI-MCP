import { pendingFeaturesNote, pendingToolBanner } from "./pending-features.js";
import { webUiHandoff } from "../tdei-shared/web-ui-handoffs.js";
import { coreCompanionNote } from "../tdei-shared/companion-servers.js";
import { lookupToolInstruction } from "../tdei-shared/register-openapi-tools.js";
import { shortWorkspaceOperationName } from "./operation-names.js";

/**
 * Extra LLM-facing guidance appended to discovered Workspace OpenAPI tool
 * descriptions. Keys are the final short tool names (the FastAPI operationId up
 * to "_api_v1_"). Facts come from
 * the Workspaces OpenAPI spec and the TCAT wiki (taskarcenteratuw.github.io/tcat-wiki).
 */

const FILE_UPLOAD_HINT =
  "MCP never accepts file bytes: ask for the absolute path of the file on the CLIENT machine and pass it in the file field (or file_path for upload_project_aoi). The tool sends nothing: it returns a ready client-side upload instruction, a curlCommand with the caller's bearer embedded plus a machine-readable `transfer` object (method, url, headers with Authorization: Bearer <redacted>, form_fields, file_field, file_path, content_type, accepted_extensions, max_bytes). Execute the curl on the client machine, or send `transfer` with your own token if you cannot run curl.";
const JOB_HINT =
  "Creation/import is asynchronous: poll get_jobs_by_workspace_id / get_job_by_id (and the workspace's importStatus) until it completes before editing or configuring the workspace.";
const DESTRUCTIVE = "Destructive: do this only when the user explicitly asks, and confirm the target first.";

/** externalAppAccess is the "Publish this workspace for external apps" setting. */
export const EXTERNAL_APP_ACCESS_HELP =
  "externalAppAccess is the workspace setting that makes the workspace appear in AVIV ScoutRoute (ASR), the mobile app used to collect pedestrian and accessibility data. " +
  "It is OFF by default for new workspaces and must be enabled explicitly after creation; only workspace owners and TDEI project-group POCs can change it. " +
  "It is separate from making data public: workspace data stays private to its project group until exported and published through the TDEI workflow. " +
  "The API stores it as an integer, labelled in the Workspaces app as 0 = Disabled, 1 = Public, 2 = Project Group Only (the 'Publish this workspace for external apps' switch writes 1 or 0; the dashboard shows the label). " +
  "Use 1 to enable it as the switch does; 2 is the project-group-only variant and should only be set when the user asks for it. Read the current value with the get workspace tool first and confirm with the user before changing it. Only the workspace owner (lead) can change it in the app.";

const ASR_ENABLE_STEPS =
  "To make a workspace available for ASR: (1) ask the user for the Long Form Quest Definition (LFQD) as JSON or a direct URL; (2) save it with the update long quest settings tool; " +
  "(3) enable external app access with the update workspace tool; (4) verify with get_my_workspaces gig_only=true (it returns only OSW workspaces open to external apps, i.e. the ones ScoutRoute can use) and tell the user to refresh or switch workspace in ASR; only members of the workspace's project group see it. " +
  "A saved quest definition without app access enabled is not a mobile deployment.";

const CONTRIBUTIONS_HELP =
  "There is no workspace-wide contribution-count endpoint, and a 'contribution' means one of two things. Ask which if unclear. " +
  "(1) PEOPLE (the web UI Contributors/Contributions tabs): list project roles gives each user's role in a tasking project (lead, validator, contributor); count by role. " +
  "(2) ACTIVITY: a changeset is the unit (ASR quest answers and Rapid/JOSM edits are committed immediately and reviewed afterwards). Count it WITHOUT paging through results: every audit and task list returns pagination.total, so call with page_size=1 and read the total. " +
  "Changesets per tasking project: list project audit with event_type=changeset_submitted (add actor_user_id for one person, occurred_from / occurred_to ISO dates for a period, task_number for one task); results are newest first. " +
  "Tasks by state: list tasks with status to_map, to_review, to_remap or completed; last_mapper_id gives the tasks one contributor last mapped. " +
  "A workspace-wide figure is the sum over its tasking projects (list projects first, filter by status draft, open or done); if there are many projects, ask which project or period instead of calling for all. " +
  "Say which measure you used and that edits made outside the tasking flow are not in the audit log. A changeset is not proof an observation is correct. " +
  "Per-changeset detail (author, time, sources, comments, before/after values) and edit history are only in the Workspaces web UI; through this API only the augmented diff of a known changeset id is available.";

const CREATION_METHODS =
  "Three creation methods: (a) Blank: create_workspace with no tdeiRecordId, starts with no map data; (b) From TDEI: create_workspace with tdeiRecordId (and tdeiServiceId) for a dataset already stored in TDEI; " +
  "(c) From File: create_workspace_from_file uploads a local OpenSidewalks (OSW) data file. Ask which source the user wants when it is unclear. " +
  "Every method needs a workspace title and a project group; the source dataset or file is needed for (b) and (c). " +
  "Any member with access can work with workspace data, but reviewing changesets, changing settings and uploading an export to TDEI need the matching workspace or TDEI project-group role.";

/** Export to TDEI has no API operation: the web UI is the recommended way; an advanced API recipe (export-to-tdei.ts) exists. */
export const EXPORT_TO_TDEI_HELP = `${webUiHandoff("export_workspace").replace("Web UI only, no MCP operation: to export", "Recommended: export from the Workspaces web app. To export")} Present this as the recommended option, not as something you cannot do. Do NOT run the API export recipe on your own; use it only if the user explicitly asks you to do the export yourself (see "Export a workspace to TDEI" in the server instructions).`;
const EDIT_FEATURES_HELP = webUiHandoff("edit_workspace_features");
const REVIEW_CHANGESETS_HELP = webUiHandoff("review_changesets");

const ROLES_HELP =
  "Role layers are separate. Workspace roles (lead, validator, contributor) and tasking-project roles use the same labels but the API does not define their permissions; do not infer a permission matrix. " +
  "TDEI project-group roles (for example POC, osw_data_generator) are a different layer, not in this API; only if the user asks about those, they are read from the SSO token via tdei_get_my_identity on the matching tdei-core-* server (a cross-server request: follow the companion-server rule). " +
  "Project-group membership does not by itself grant workspace editing, review, export or publication rights.";

const TDEI_WORKSPACE_TOOL_INSTRUCTIONS: Readonly<Record<string, string>> = {
  get_my_workspaces:
    `Call this first and cache every workspace id and title. Pass gig_only=true when the user asks which workspaces are available in ASR / ScoutRoute / the mobile apps (it returns only OSW workspaces open to external apps); omit it for "my workspaces".  almost every other workspace tool is scoped by workspace_id. Never guess one. ` +
    `Each item has the caller's workspace role, tdeiProjectGroupId (an id only; show ids as they are, and only if the user asks for project group NAMES do you need tdei_list_my_project_groups on the matching tdei-core-* server, a cross-server request), projectsCount and membersCount. ` +
    `To answer "my workspaces and roles, grouped by project group", join those two sources and render a markdown table. ${ROLES_HELP} ${coreCompanionNote()}`,

  create_workspace:
    `Create a workspace: an editable private COPY of a TDEI dataset, or a blank one. ${CREATION_METHODS} Required: type (osw, pathways or flex; use the dataset's data type), title and tdeiProjectGroupId. ` +
    `For a copy of a dataset also pass tdeiRecordId (the TDEI dataset id) and tdeiServiceId (the dataset's service_id). ` +
    `ALWAYS ask the user for the workspace name and the project group first; never choose either for them. If the user does not know the project group id, offer their project groups by listing them from tdei_list_my_project_groups on the matching tdei-core-* server as a table (this step is cross-server: follow the companion-server rule if that server is missing). ` +
    `Only when the user asks for "latest dataset for <place>" (or another dataset search), resolve the dataset on the matching tdei-core-* server with tdei_find_datasets (place, dataType osw, status Publish, latest:true), show the match table and let the user confirm one row. ` +
    `Before creating, call the name/creation check tools (check_workspace_name; check_workspace_create where present) and stop with the reason when the name is taken or canCreate is false. ` +
    `The workspace is a snapshot: later dataset versions are not synced, the source dataset is not modified, and the workspace is not public. ${JOB_HINT} ` +
    `Report the new workspace id plus the source dataset id and version for lineage. ${pendingFeaturesNote()} Then offer the next step, editing: ${EDIT_FEATURES_HELP} ${coreCompanionNote()}`,

  create_workspace_from_file: `${CREATION_METHODS} ${FILE_UPLOAD_HINT} The file must be a supported OpenSidewalks (OSW) file. Requires type, title and tdeiProjectGroupId: ask the user for the title and project group (list the project groups from the matching tdei-core-* server only if the user does not know the id). ${JOB_HINT} ${coreCompanionNote()}`,

  check_workspace_name:
    "Checks whether a workspace title is available in a project group (requires title and tdeiProjectGroupId, a uuid). Returns {available}. Call before create_workspace and tell the user if the name is taken.",
  check_workspace_create: `Checks whether a workspace can be created for a type, project group and optional tdeiRecordId (dataset id). If canCreate is false, report the reason and stop; most often the user lacks access to the project group or dataset.`,
  get_fixmes: "Lists the fixmes of a workspace.",
  get_team_invite: `${pendingToolBanner()} What the Join Team screen shows for a team campaign code: workspace and team names, whether the campaign is active, and whether the caller is already in the project group or on the team. Needs workspace_id, team_id and the code (get it from get_team_join_link). Changes nothing.`,

  get_workspace_bbox:
    "Bounds of all workspace data: min_lat, min_lon, max_lat, max_lon (204/empty when the workspace never held a node). Step 1 of exporting a workspace to TDEI: no bounds means nothing to export. To export, the recommended way is the Workspaces web UI (see get_workspace); the runbook in the server instructions is only for when the user asks you to do it yourself.",

  get_workspace: `Get one workspace (includes tdeiRecordId/tdeiServiceId lineage, role and importStatus). Note externalAppAccess: ${EXTERNAL_APP_ACCESS_HELP} ${EXPORT_TO_TDEI_HELP}`,
  update_workspace:
    `Update title, description, externalAppAccess, autoFlagReview (auto-flag contributor changesets for review) and overrideConflicts. ` +
    `overrideConflicts=true switches the workspace to "last edit wins": when two contributors change the same field of the same feature, the newest edit silently replaces the other instead of the conflict being resolved per field. It bypasses conflict resolution for the whole workspace and the replaced edits are not recoverable from here, so it is DANGEROUS: only set it when the user explicitly asks for it, explain that, and pass confirm: true; without confirm: true the call is refused and nothing changes. overrideConflicts=false or omitting it keeps per-field resolution. ` +
    `Only workspace owners and project-group POCs can change settings. ${EXTERNAL_APP_ACCESS_HELP} ${ASR_ENABLE_STEPS}`,
  delete_workspace: `${DESTRUCTIVE} Irreversible: confirm the workspace title with the user first.`,

  get_long_quest_def: "Returns the active AVIV ScoutRoute Long Form Quest Definition (LFQD) JSON for the workspace.",
  get_long_quest_settings:
    "Returns how the LFQD is sourced: type NONE, JSON (stored in Workspaces) or URL (fetched from an external address at runtime).",
  update_long_quest_settings:
    `Set the AVIV ScoutRoute (ASR) Long Form Quest Definition. type is NONE, JSON (pass the definition as valid JSON) or URL (pass a direct URL to a JSON definition; it is fetched at runtime, not stored). ` +
    `Ask the user for the LFQD if they have not given it, and validate that it is valid JSON before saving. ${ASR_ENABLE_STEPS}`,
  get_imagery_settings:
    "Returns the workspace's custom imagery definition (raw JSON, same schema as the ASR imagery list).",
  update_imagery_settings:
    "Set custom imagery with a raw JSON definition that follows the ASR imagery-list schema; ask the user for the JSON and validate it first. Check the imagery source's access and attribution terms. Only a raw JSON definition (an array) is accepted: the Workspaces API has no URL type for imagery (unlike update_long_quest_settings), so if the user only has a URL, say it cannot be set through the API yet and ask for the imagery JSON instead.",

  get_jobs_by_workspace_id:
    "Workspace jobs (import, creation, export-style processing): GET /api/v1/workspaces/{workspace_id}/jobs. Use whenever the previous task was a workspace create or workspace-related task (the job_id came from create_workspace, create_workspace_from_file, or any other workspace operation) — poll here, never with the core GET /api/v1/jobs API (tdei_list_jobs). Also use when the user explicitly asks for workspace jobs, workspace import status, or names a workspace job — job status otherwise defaults to the TDEI core job API (tdei_list_jobs). Poll after any async action and read the result when the job completes.",
  get_job_by_id:
    "One workspace job by id: GET /api/v1/workspaces/jobs/{job_id}. Use whenever the previous task was a workspace create or workspace-related task (the job_id came from a workspace operation) — never poll a workspace job_id with the core GET /api/v1/jobs API (tdei_list_jobs). Also use when the user explicitly asks for workspace jobs. Do not treat a job as finished until its status says so.",

  get_privileged_workspace_members: `Lists privileged workspace members and their roles (lead, validator, ...). It is NOT the full member list: contributors who hold no privileged role are not in it, and the Workspaces API has no endpoint that lists every member (only per-team lists via get_members_in_workspace_team and tasking project roles via list_project_roles). Say that when asked for "all members" and answer from those sources, labelled as partial. ${ROLES_HELP}`,
  assign_member_role: `Assign a workspace role (lead, validator, contributor). ${ROLES_HELP} Confirm the user and role first.`,
  remove_member_role: `${DESTRUCTIVE}`,

  list_project_audit: `Audit events for one tasking project (paginated). ${CONTRIBUTIONS_HELP}`,
  list_task_audit: `Audit events for one task. ${CONTRIBUTIONS_HELP}`,
  list_tasks: `Tasks of a tasking project with status (paginated). Use for task-status counts. ${CONTRIBUTIONS_HELP}`,
  list_project_roles: `Roles per user in one tasking project (lead, validator, contributor). This is the data behind the web UI Contributors tab. ${CONTRIBUTIONS_HELP}`,
  list_projects:
    "Tasking projects in a workspace (not TDEI project groups). Filters: status (draft, open, done), text_search, page, page_size. List these before tasks and cache project ids; the response pagination.total gives the project count.",
  submit_changeset:
    "Record an OSM changeset against a task (osm_changeset_id). Changesets are how contributions land in a workspace; they are committed immediately and reviewed afterwards.",
  get_changeset_adiff: `Augmented diff of one changeset id: use it to show what a contribution changed. ${REVIEW_CHANGESETS_HELP} To explain what changed between a workspace and its source dataset, compare the source lineage from get_workspace (tdeiRecordId, version) with the changesets involved; there is no whole-workspace diff endpoint, and the per-feature edits view (review or restore) is only in the Workspaces web UI.`,
  resolve_changeset: `Mark a changeset as reviewed (this is what Mark as Reviewed in the Workspaces review view calls). Only a validator or the workspace owner (lead) can; confirm the workspace and changeset id with the user first. Inspecting the changeset in detail is still easier in the web UI. ${REVIEW_CHANGESETS_HELP}`,

  upload_project_aoi: `Set the area of interest of a tasking project from GeoJSON (Polygon, MultiPolygon, Feature or FeatureCollection). Pass the GeoJSON inline as the body, or file_path with a GeoJSON file on the client machine. ${FILE_UPLOAD_HINT}`,
  reset_task: DESTRUCTIVE,
  reset_project: DESTRUCTIVE,
};

/** "create_workspace_api_v1_workspaces_post" -> "create_workspace". Kept here for backwards compat. */
export { shortWorkspaceOperationName } from "./operation-names.js";

export function augmentWorkspaceToolDescription(operationName: string, description: string | undefined) {
  const short = shortWorkspaceOperationName(operationName);
  return lookupToolInstruction(TDEI_WORKSPACE_TOOL_INSTRUCTIONS, short, description);
}
