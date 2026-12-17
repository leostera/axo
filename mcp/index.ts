/**
 * MCP TypeScript SDK (v2.5+) extensions for all `dev.leostera.mcp/*` specifications.
 */
export * from "./shared/extension.ts";

export {
  EXTENSION_ID as MANAGED_AGENTS_EXTENSION_ID,
  MANAGED_AGENTS_TOOL_SPECS,
  ManagedAgentsError,
  createManagedAgentsClient,
  managedAgentsClientExtension,
  managedAgentsExtension,
  type ManagedAgentsBackend,
  type ManagedAgentsExtensionOptions,
} from "./managed-agents/extension.ts";

export {
  EXTENSION_ID as SESSIONS_EXTENSION_ID,
  SESSIONS_TOOL_SPECS,
  SessionsError,
  createSessionsClient,
  sessionsClientExtension,
  sessionsExtension,
  type SessionsBackend,
  type SessionsExtensionOptions,
} from "./sessions/extension.ts";

export {
  EXTENSION_ID as TIMERS_EXTENSION_ID,
  TIMERS_TOOL_SPECS,
  TimersError,
  createTimersClient,
  timersClientExtension,
  timersExtension,
  type TimersBackend,
  type TimersExtensionOptions,
} from "./timers/extension.ts";

export {
  EXTENSION_ID as TERMINALS_EXTENSION_ID,
  TERMINALS_TOOL_SPECS,
  TerminalsError,
  createTerminalsClient,
  terminalsClientExtension,
  terminalsExtension,
  type TerminalsBackend,
  type TerminalsExtensionOptions,
} from "./terminals/extension.ts";

export {
  EXTENSION_ID as COMPUTER_USE_EXTENSION_ID,
  COMPUTER_USE_TOOL_SPECS,
  ComputerUseError,
  createComputerUseClient,
  computerUseClientExtension,
  computerUseExtension,
  type ComputerUseBackend,
  type ComputerUseExtensionOptions,
} from "./computer-use/extension.ts";

export {
  EXTENSION_ID as PROJECTS_EXTENSION_ID,
  PROJECTS_TOOL_SPECS,
  ProjectsError,
  createProjectsClient,
  projectsClientExtension,
  projectsExtension,
  type ProjectsBackend,
  type ProjectsExtensionOptions,
} from "./projects/extension.ts";
