// HTTP only composes the shared account MCP implementation; cloud tools use the same handlers directly.
export {
  serveAccountManagedAgentsMcp,
  serveHostManagedAgentsMcp,
  serveOAuthAuthorizationServer,
  serveOAuthProtectedResource,
  fleetToolDefinitions,
  callAccountTool,
  type ManagedAgentsMcpEnv,
} from "../mcp/account-tools";
