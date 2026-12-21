import type { CloudProviderId } from "@axo/protocol";
import type { OpenAIGrant } from "@axo/apps";

/** Trusted Worker-only credential boundary. Never exposed by client RPC, HTTP or MCP. */
export type ResolvedCloudProvider = {
  provider: CloudProviderId;
  accountId: string;
  baseUrl: string;
  credential:
    | { kind: "apiKey"; apiKey: string }
    | OpenAIGrant
    | { kind: "anthropic" | "xai"; accessToken: string; refreshToken: string; expiresAt: number; accountLabel?: string };
};
