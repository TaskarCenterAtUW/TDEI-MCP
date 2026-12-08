import type { OpenApiToolDefinition } from "../openapi/openapi-mcp-client.js";
import type { OpenApiClientLike } from "../tdei-user/composite-client.js";
import { resolveTdeiEnvironment, workspacesUrl, type TdeiEnvironment } from "../tdei-shared/web-ui-handoffs.js";

type ToolResult = Awaited<ReturnType<OpenApiClientLike["callTool"]>>;

export const JOIN_LINK_TOOL = "get_team_join_link";
export const LIST_CHANGESETS_TOOL = "list_workspace_changesets";
export const GET_CHANGESET_TOOL = "get_changeset";
export const UPDATE_WORKSPACE_TOOL = "update_workspace";

const CHANGESET_PAGE_MAX = 100;

interface ExtrasOptions {
  /** Base URL of the Workspaces API (also serves the OSM-compatible API under /workspace/{id}/api/0.6). */
  apiUrl: string;
  headersProvider: () => Promise<HeadersInit>;
  fetchImpl?: typeof fetch | undefined;
  environment?: TdeiEnvironment | undefined;
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function integerArg(args: Record<string, unknown>, key: string): number {
  const raw = args[key];
  const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${key} is required and must be a positive integer.`);
  }
  return value;
}

function isoArg(args: Record<string, unknown>, key: string): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new Error(`${key} must be an ISO 8601 date or date-time (for example 2026-12-01 or 2026-12-01T00:00:00Z).`);
  }
  return new Date(raw).toISOString();
}

/** Shape one OSM changeset (JSON API) into the fields the assistant needs. Reviewed/flagged are not part of the OSM schema. */
export function summarizeChangeset(raw: Record<string, unknown>): Record<string, unknown> {
  const tags = raw.tags && typeof raw.tags === "object" ? (raw.tags as Record<string, unknown>) : {};
  return {
    id: raw.id,
    author: raw.user ?? null,
    authorId: raw.uid ?? null,
    createdAt: raw.created_at ?? null,
    closedAt: raw.closed_at ?? null,
    open: raw.open ?? raw.closed_at === undefined,
    commentsCount: raw.comments_count ?? 0,
    changesCount: raw.changes_count ?? null,
    tags,
  };
}

const NOT_VERIFIED =
  "The OSM-compatible changeset API is reached through the Workspaces gateway at /workspace/{workspace_id}/api/0.6/. " +
  "Reviewed and flagged state is not exposed by that API (the Workspaces spec only offers resolve_changeset to write it), so " +
  "filter on tags yourself and tell the user that reviewed/flagged listing needs a backend change (a reviewed/flagged field plus filters on GET /changesets).";

const EXTRA_TOOLS: OpenApiToolDefinition[] = [
  {
    name: JOIN_LINK_TOOL,
    readOnly: true,
    description:
      "Return the campaign code and the join details of one workspace team, so the user can share it or turn it into a QR code. " +
      "Needs workspace_id and team_id (list teams with get_all_teams_for_workspace). The code comes from the team's campaign (get_team_for_workspace); " +
      "nothing else in the API returns it. A team without a campaign has no code: say so and stop. " +
      "To confirm what a code shows a joiner, call get_team_invite with this code (on servers that have it).",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "integer", description: "Workspace id." },
        team_id: { type: "integer", description: "Team id inside the workspace." },
      },
      required: ["workspace_id", "team_id"],
    },
  },
  {
    name: LIST_CHANGESETS_TOOL,
    readOnly: true,
    description:
      "List the changesets (contributions) of one workspace, newest first, with id, author, created and closed time, open state, comment count and tags. " +
      "Filters: author (display name or user id), created_after / created_before (ISO dates), state open|closed, tag_key / tag_value (matched on the returned tags), limit (max 100). " +
      "Page by passing the oldest createdAt you received as created_before. Use get_changeset for one id and get_changeset_adiff for what it changed. " +
      NOT_VERIFIED,
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "integer", description: "Workspace id." },
        author: { type: "string", description: "Display name or numeric user id of the contributor." },
        created_after: { type: "string", description: "ISO 8601 date or date-time (changesets closed after it)." },
        created_before: { type: "string", description: "ISO 8601 date or date-time (changesets created before it)." },
        state: { type: "string", enum: ["open", "closed"], description: "Only open or only closed changesets." },
        tag_key: { type: "string", description: "Keep changesets that carry this tag key." },
        tag_value: { type: "string", description: "With tag_key: keep changesets whose tag has exactly this value." },
        limit: { type: "integer", minimum: 1, maximum: CHANGESET_PAGE_MAX, description: "Page size, default 100." },
      },
      required: ["workspace_id"],
    },
  },
  {
    name: GET_CHANGESET_TOOL,
    readOnly: true,
    description:
      "One changeset of a workspace by id, with author, times, open state, comment count, tags and (when present) its discussion. " +
      "For the edited features use get_changeset_adiff. " +
      NOT_VERIFIED,
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "integer", description: "Workspace id." },
        changeset_id: { type: "integer", description: "OSM changeset id." },
      },
      required: ["workspace_id", "changeset_id"],
    },
  },
];

const CONFIRM_PROPERTY = {
  type: "boolean",
  description:
    "Required true when overrideConflicts is set. overrideConflicts=true makes the last edit win for every conflicting field in the workspace; set it only after the user has confirmed.",
};

/**
 * Wraps a Workspaces OpenAPI client with the tools the spec cannot express: the team join link (a projection
 * of get_team_for_workspace), changeset listing through the OSM-compatible API, and the `confirm` guard on
 * update_workspace's overrideConflicts. Everything else is delegated untouched.
 */
export class WorkspaceExtrasClient implements OpenApiClientLike {
  private readonly fetchImpl: typeof fetch;
  private readonly environment: TdeiEnvironment;

  constructor(
    private readonly inner: OpenApiClientLike,
    private readonly options: ExtrasOptions,
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.environment = options.environment ?? resolveTdeiEnvironment();
  }

  async listTools(): ReturnType<OpenApiClientLike["listTools"]> {
    const { tools } = await this.inner.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    const guarded = tools.map((tool) => (tool.name === UPDATE_WORKSPACE_TOOL ? withConfirm(tool) : tool));
    const extras = EXTRA_TOOLS.filter((tool) => {
      if (names.has(tool.name)) return false;
      // Only offer the join link where the team operation it reads exists.
      if (tool.name === JOIN_LINK_TOOL) return names.has("get_team_for_workspace");
      return true;
    });
    return { tools: [...guarded, ...extras] };
  }

  async callTool(name: string, args: Record<string, unknown>): ReturnType<OpenApiClientLike["callTool"]> {
    switch (name) {
      case JOIN_LINK_TOOL:
        return this.joinLink(args);
      case LIST_CHANGESETS_TOOL:
        return this.listChangesets(args);
      case GET_CHANGESET_TOOL:
        return this.getChangeset(args);
      case UPDATE_WORKSPACE_TOOL: {
        const { confirm, ...rest } = args;
        if (rest.overrideConflicts === true && confirm !== true) {
          throw new Error(
            "overrideConflicts=true makes the last edit win for every conflicting field in this workspace and bypasses conflict resolution. " +
              "Ask the user to confirm, then call update_workspace again with confirm: true. Nothing was changed.",
          );
        }
        return this.inner.callTool(name, rest);
      }
      default:
        return this.inner.callTool(name, args);
    }
  }

  isConnected(): boolean {
    return this.inner.isConnected();
  }

  refresh(): ReturnType<OpenApiClientLike["refresh"]> {
    return this.inner.refresh();
  }

  close(): ReturnType<OpenApiClientLike["close"]> {
    return this.inner.close();
  }

  private async joinLink(args: Record<string, unknown>): Promise<ToolResult> {
    const workspaceId = integerArg(args, "workspace_id");
    const teamId = integerArg(args, "team_id");
    const result = await this.inner.callTool("get_team_for_workspace", { workspace_id: workspaceId, team_id: teamId });
    const text = result.content.find((block) => block.type === "text")?.text;
    let team: Record<string, unknown>;
    try {
      team = JSON.parse(typeof text === "string" ? text : "{}") as Record<string, unknown>;
    } catch {
      throw new Error("get_team_for_workspace returned a response that is not JSON; cannot read the campaign code.");
    }
    const campaign = team.campaign as { id?: string; code?: string } | null | undefined;
    if (!campaign?.code) {
      return textResult({
        workspaceId,
        teamId,
        teamName: team.name ?? null,
        campaignCode: null,
        message:
          "This team has no campaign, so it has no join code. A campaign is created in the TDEI portal/Workspaces web UI.",
      });
    }
    return textResult({
      workspaceId,
      teamId,
      teamName: team.name ?? null,
      memberCount: team.member_count ?? null,
      campaignId: campaign.id ?? null,
      campaignCode: campaign.code,
      // The Workspaces web app builds the QR/join page from these three values. The page URL format is owned by the
      // web app, not by this API, so only its origin is given; do not invent a path.
      workspacesWebUrl: workspacesUrl(this.environment, "/dashboard"),
      qrPayload: { workspaceId, teamId, campaignCode: campaign.code },
      joinInstructions:
        "The joiner opens the team invite QR in the Workspaces web app and chooses Join Team; the backend applies the code (POST join_workspace_team with campaignCode).",
    });
  }

  private async osmGet(path: string, query: URLSearchParams, workspaceId: number): Promise<unknown> {
    const base = `${this.options.apiUrl.replace(/\/+$/, "")}/workspace/${workspaceId}/api/0.6/${path}`;
    const url = new URL(base);
    query.forEach((value, key) => url.searchParams.set(key, value));
    const headers = new Headers(await this.options.headersProvider());
    headers.set("Accept", "application/json");
    headers.set("X-Workspace", String(workspaceId));
    const response = await this.fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(30_000) });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`Changeset request failed with status ${response.status}: ${body.slice(0, 300)}`);
    }
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error("The changeset API did not return JSON (it may only answer XML on this environment).");
    }
  }

  private async listChangesets(args: Record<string, unknown>): Promise<ToolResult> {
    const workspaceId = integerArg(args, "workspace_id");
    const query = new URLSearchParams();
    const author = typeof args.author === "string" ? args.author.trim() : "";
    if (author) query.set(/^\d+$/.test(author) ? "user" : "display_name", author);
    const after = isoArg(args, "created_after");
    const before = isoArg(args, "created_before");
    if (after || before) query.set("time", `${after ?? "1970-01-01T00:00:00Z"}${before ? `,${before}` : ""}`);
    if (args.state === "open") query.set("open", "true");
    if (args.state === "closed") query.set("closed", "true");
    const limit = Math.min(
      Math.max(Number(args.limit ?? CHANGESET_PAGE_MAX) || CHANGESET_PAGE_MAX, 1),
      CHANGESET_PAGE_MAX,
    );
    query.set("limit", String(limit));
    const payload = (await this.osmGet("changesets.json", query, workspaceId)) as { changesets?: unknown[] };
    let changesets = (payload.changesets ?? []).map((item) => summarizeChangeset(item as Record<string, unknown>));
    const tagKey = typeof args.tag_key === "string" ? args.tag_key : undefined;
    if (tagKey) {
      const tagValue = typeof args.tag_value === "string" ? args.tag_value : undefined;
      changesets = changesets.filter((item) => {
        const tags = item.tags as Record<string, unknown>;
        return tagKey in tags && (tagValue === undefined || tags[tagKey] === tagValue);
      });
    }
    const oldest = changesets.length ? String(changesets[changesets.length - 1]!.createdAt ?? "") : "";
    return textResult({
      workspaceId,
      count: changesets.length,
      changesets,
      nextPage: changesets.length >= limit && oldest ? { created_before: oldest } : null,
      note: "Reviewed and flagged state is not available from this API; see the tool description.",
    });
  }

  private async getChangeset(args: Record<string, unknown>): Promise<ToolResult> {
    const workspaceId = integerArg(args, "workspace_id");
    const changesetId = integerArg(args, "changeset_id");
    const payload = (await this.osmGet(
      `changeset/${changesetId}.json`,
      new URLSearchParams({ include_discussion: "true" }),
      workspaceId,
    )) as { changeset?: Record<string, unknown>; elements?: Array<Record<string, unknown>> };
    const raw = payload.changeset ?? payload.elements?.[0] ?? (payload as Record<string, unknown>);
    return textResult({
      workspaceId,
      ...summarizeChangeset(raw),
      discussion: raw.discussion ?? [],
    });
  }
}

function withConfirm(tool: OpenApiToolDefinition): OpenApiToolDefinition {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> };
  return {
    ...tool,
    inputSchema: { ...tool.inputSchema, properties: { ...schema.properties, confirm: CONFIRM_PROPERTY } },
  };
}
