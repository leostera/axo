import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AXO_CLOUD_BASE_URL_ENV,
  AXO_CLOUD_PROVIDER_ID,
  AXO_CLOUD_TOKEN_ENV,
  DEFAULT_AXO_CLOUD_BASE_URL,
} from "./constants.ts";
import { aggregateBaseUrlFromOrigin, parseAxoCloudBaseUrl } from "./url.ts";

export type TokenSource = "secret" | "env" | "auth.json" | "none";

export interface ResolvedToken {
  token: string | null;
  source: TokenSource;
}

export interface ResolveTokenOptions {
  secretToken?: string | null;
  environment?: NodeJS.ProcessEnv;
  agentDir?: string;
  providerId?: string;
}

export function resolvePiAgentDir(environment: NodeJS.ProcessEnv = process.env): string {
  const override = environment.PI_CODING_AGENT_DIR?.trim();
  if (override && override.length > 0) return override;
  const home = environment.HOME?.trim();
  return join(home && home.length > 0 ? home : homedir(), ".pi", "agent");
}

/** Reads the `axo-cloud` model token from Pi's `auth.json` (the same file `axo models token create` writes). */
export function readAuthJsonToken(
  agentDir: string = resolvePiAgentDir(),
  providerId: string = AXO_CLOUD_PROVIDER_ID,
): string | null {
  try {
    const raw = readFileSync(join(agentDir, "auth.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = parsed?.[providerId];
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (typeof entry === "object" && entry !== null) {
      const record = entry as { type?: unknown; key?: unknown };
      if (record.type === "api_key" && typeof record.key === "string") {
        const trimmed = record.key.trim();
        return trimmed.length > 0 ? trimmed : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves the model token in precedence order:
 * 1. VS Code SecretStorage (`Axo: Set Model Token`)
 * 2. `AXO_CLOUD_MODEL_TOKEN`
 * 3. `<agent-dir>/auth.json` `axo-cloud` entry
 */
export function resolveToken(options: ResolveTokenOptions = {}): ResolvedToken {
  const secret = options.secretToken?.trim();
  if (secret && secret.length > 0) return { token: secret, source: "secret" };

  const environment = options.environment ?? process.env;
  const envToken = environment[AXO_CLOUD_TOKEN_ENV]?.trim();
  if (envToken && envToken.length > 0) return { token: envToken, source: "env" };

  const authToken = readAuthJsonToken(
    options.agentDir ?? resolvePiAgentDir(environment),
    options.providerId ?? AXO_CLOUD_PROVIDER_ID,
  );
  if (authToken !== null) return { token: authToken, source: "auth.json" };

  return { token: null, source: "none" };
}

function readConfiguredModelsJsonBaseUrl(agentDir: string, providerId: string): string | null {
  try {
    const raw = readFileSync(join(agentDir, "models.json"), "utf8");
    const parsed = JSON.parse(raw) as { providers?: Record<string, { baseUrl?: unknown }> };
    const candidate = parsed?.providers?.[providerId]?.baseUrl;
    if (typeof candidate !== "string" || candidate.trim().length === 0) return null;
    return parseAxoCloudBaseUrl(candidate);
  } catch {
    return null;
  }
}

export interface ResolveBaseUrlOptions {
  settingBaseUrl?: string;
  environment?: NodeJS.ProcessEnv;
  agentDir?: string;
  providerId?: string;
}

/**
 * Resolves the effective gateway base URL. The VS Code setting wins when customized
 * (anything other than the default); otherwise this follows pi-axo's precedence:
 * `AXO_CLOUD_BASE_URL`, `AXO_RELAY_URL` origin + `/inference/v1`,
 * `<agent-dir>/models.json` `providers["axo-cloud"].baseUrl`, then production.
 */
export function resolveBaseUrl(options: ResolveBaseUrlOptions = {}): string {
  const setting = options.settingBaseUrl?.trim();
  if (setting && setting.length > 0 && setting !== DEFAULT_AXO_CLOUD_BASE_URL) {
    return parseAxoCloudBaseUrl(setting);
  }
  const environment = options.environment ?? process.env;
  const explicit = environment[AXO_CLOUD_BASE_URL_ENV]?.trim();
  if (explicit && explicit.length > 0) {
    return parseAxoCloudBaseUrl(explicit);
  }
  const relay = environment.AXO_RELAY_URL?.trim();
  if (relay && relay.length > 0) {
    return aggregateBaseUrlFromOrigin(relay);
  }
  const agentDir = options.agentDir ?? resolvePiAgentDir(environment);
  const configured = readConfiguredModelsJsonBaseUrl(agentDir, options.providerId ?? AXO_CLOUD_PROVIDER_ID);
  if (configured !== null) return configured;
  return DEFAULT_AXO_CLOUD_BASE_URL;
}

export function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

export function maskToken(token: string): string {
  if (token.length <= 16) return "…";
  return `${token.slice(0, 7)}…${token.slice(-4)}`;
}
