/**
 * Shared OAuth 2.1 PKCE and OpenAI Codex device-code helpers used by Axo Cloud Providers
 * (RFD0103) and first-class `mcpfs` (RFD0104).
 *
 * Legacy built-in Axo Apps were retired in RFD0104 Phase 3 in favor of `mcpfs`.
 */
export * from "./errors";
export {
  CODEX_CLIENT_ID,
  DEVICE_CODE_LIFETIME_MS,
  DEVICE_VERIFICATION_URL,
  OPENAI_ISSUER,
  pollDeviceCode,
  refreshOpenAIGrant,
  requestDeviceCode,
  revokeOpenAIGrant,
  type DeviceCode,
  type OpenAIGrant,
} from "./oauth/openai";
/** PKCE and state, from oauth4webapi, for OAuth 2.1 sign-in flows. */
export {
  calculatePKCECodeChallenge as pkceChallenge,
  generateRandomCodeVerifier as pkceVerifier,
  generateRandomState as randomState,
} from "oauth4webapi";
