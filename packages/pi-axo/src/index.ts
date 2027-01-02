import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAxoCloudProvider } from "./axo-cloud-provider.js";
import { installAxoPiExtension, type AxoPiExtensionConfig } from "./extension.js";
import { exitWithAxod, watchLifeline } from "./lifeline.js";
import { installRemoteView, parseRemoteViewConfig } from "./remote-view.js";

const BRIDGE_ENV_KEYS = [
  "AXO_PI_BRIDGE_SOCKET",
  "AXO_SOCKET",
  "AXO_PI_SESSION_FILE",
  "AXO_SESSION_ID",
  "AXO_PANE_ID",
  "AXO_PI_BRIDGE_TOKEN",
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
// Keep aligned with MAX_PI_BRIDGE_SOCKET_PATH_BYTES in Axod's session manager.
const MAX_PI_BRIDGE_SOCKET_PATH_BYTES = 100;

export function parseAxoPiExtensionConfig(environment: NodeJS.ProcessEnv): AxoPiExtensionConfig | null {
  const bridgeSocketPath = environment.AXO_PI_BRIDGE_SOCKET;
  const axodSocketPath = environment.AXO_SOCKET;
  const piSessionFile = environment.AXO_PI_SESSION_FILE;
  const axoSessionId = environment.AXO_SESSION_ID;
  const axoPaneId = environment.AXO_PANE_ID;
  const bridgeToken = environment.AXO_PI_BRIDGE_TOKEN;
  if (bridgeSocketPath === undefined || axodSocketPath === undefined || piSessionFile === undefined || axoSessionId === undefined || axoPaneId === undefined || bridgeToken === undefined) return null;
  for (const socket of [bridgeSocketPath, axodSocketPath]) {
    if (!socket.startsWith("/") || socket.includes("\0") || Buffer.byteLength(socket, "utf8") > MAX_PI_BRIDGE_SOCKET_PATH_BYTES) return null;
  }
  if (bridgeSocketPath === axodSocketPath) return null;
  if (!piSessionFile.startsWith("/") || piSessionFile.includes("\0") || Buffer.byteLength(piSessionFile, "utf8") > 4096) return null;
  if (!UUID_PATTERN.test(axoSessionId) || !UUID_PATTERN.test(axoPaneId) || !UUID_PATTERN.test(bridgeToken)) return null;
  return { bridgeSocketPath, axodSocketPath, piSessionFile, axoSessionId, axoPaneId, bridgeToken };
}

export { createAxoPiExtension, installAxoPiExtension, type AxoPiExtensionConfig } from "./extension.js";
export {
  AXO_PI_PROTOCOL_VERSION,
  parsePiControlCommand,
  parsePiSessionIdentity,
  type PiBridgeEvent,
  type PiBridgeHello,
  type PiBridgeRecord,
  type PiCommandResult,
  type PiControlAction,
  type PiControlCommand,
  type PiSessionIdentity,
} from "./protocol.js";

export {
  AXO_CLOUD_AUTOMODEL_ID,
  AXO_CLOUD_BASE_URL_ENV,
  AXO_CLOUD_DEFAULT_COMPAT,
  AXO_CLOUD_MAX_RETRIES,
  AXO_CLOUD_PINNED_PROVIDERS_ENV,
  AXO_CLOUD_PROVIDER_ID,
  AXO_CLOUD_PROVIDER_NAME,
  AXO_CLOUD_RETRY_BASE_DELAY_MS,
  AXO_CLOUD_RETRY_JITTER,
  AXO_CLOUD_RETRY_MAX_DELAY_MS,
  AXO_CLOUD_RETRY_MAX_TOTAL_DELAY_MS,
  AXO_CLOUD_TOKEN_ENV,
  AXO_CLOUD_TOKEN_PREFIX,
  DEFAULT_AXO_CLOUD_BASE_URL,
  DEFAULT_AXO_CLOUD_ORIGIN,
  DEFAULT_MODELS_CACHE_TTL_MS,
  aggregateBaseUrlFromOrigin,
  computeAxoCloudRetryDelayMs,
  createAxoCloudProviderConfig,
  createAxoCloudStreamSimple,
  defaultAutomodelConfig,
  fetchAxoCloudModels,
  formatAxoCloudHttpFailure,
  formatAxoCloudModelName,
  groupModelsByProvider,
  isLoopbackHostname,
  parseAxoCloudBaseUrl,
  parseAxoCloudErrorBody,
  parseAxoCloudModelsResponse,
  parsePinnedProviderSlugs,
  parseRetryAfterMs,
  providerPinnedBaseUrl,
  registerAxoCloudProvider,
  resolveAxoCloudBaseUrl,
  resolvePiAgentDir,
  validateProviderSlug,
  type AxoCloudErrorEnvelope,
  type AxoCloudHttpFailure,
  type AxoCloudProviderOptions,
  type AxoCloudRawModel,
  type AxoCloudRetryNotice,
  type AxoCloudRetryOptions,
} from "./axo-cloud-provider.js";
export { exitWithAxod, watchLifeline } from "./lifeline.js";
export { installRemoteView, parseRemoteViewConfig, RemoteSession, type RemoteViewConfig } from "./remote-view.js";
export { registerWidgetTool, showWidget, WIDGET_GUIDANCE, type WidgetStore } from "./widget.js";

function hasPartialBridgeEnv(environment: NodeJS.ProcessEnv): boolean {
  return BRIDGE_ENV_KEYS.some(key => environment[key] !== undefined);
}

export default function axoPiExtension(pi: ExtensionAPI): void | Promise<void> {
  // Pi goes when the axod that started it goes (RFD0041).
  watchLifeline(process.env, exitWithAxod);
  // Another Mac's Session (RFD0024): only drawn here, and only sent on.
  const remote = parseRemoteViewConfig(process.env);
  if (remote !== null) return installRemoteView(pi, remote);
  try {
    registerAxoCloudProvider(pi);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    console.error(`Axo Cloud provider unavailable: ${detail}`);
  }
  const config = parseAxoPiExtensionConfig(process.env);
  if (config === null) {
    if (hasPartialBridgeEnv(process.env)) {
      console.error("Axo Pi bridge unavailable: missing or invalid Axod environment");
    }
    return;
  }
  installAxoPiExtension(pi, config);
}
