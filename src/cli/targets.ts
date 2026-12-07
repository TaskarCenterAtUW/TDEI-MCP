export type CliEnv = "dev" | "staging" | "production";
export type CliServer = "core" | "workspace";

export interface Target {
  name: string;
  mcpUrl: string;
  oauthBase: string;
  gatewayOrigin: string;
  /** The only host file transfers may talk to. */
  apiOrigin: string;
}

/** Server names and API hosts, matching mcps.json (a test keeps them in step). */
const SERVERS: Record<CliServer, Record<CliEnv, [name: string, apiOrigin: string]>> = {
  core: {
    dev: ["tdei-core-dev", "https://api-dev.tdei.us"],
    staging: ["tdei-core-staging", "https://api-stage.tdei.us"],
    production: ["tdei-core-production", "https://api.tdei.us"],
  },
  workspace: {
    dev: ["tdei-workspace-dev", "https://ws-backend-dev.azurewebsites.net"],
    staging: ["tdei-workspace-stage", "https://ws-backend-stage.azurewebsites.net"],
    production: ["tdei-workspace-prod", "https://api.workspaces.sidewalks.washington.edu"],
  },
};

export function resolveTarget(env: CliEnv, server: CliServer, baseUrl: string): Target {
  const [name, apiOrigin] = SERVERS[server][env];
  const base = baseUrl.replace(/\/+$/, "");
  return {
    name,
    mcpUrl: `${base}/${name}/mcp`,
    oauthBase: `${base}/${name}/oauth`,
    gatewayOrigin: new URL(base).origin,
    apiOrigin,
  };
}
