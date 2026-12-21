import { AxoRpcError } from "@axo/app";
import { ASSISTANT_CONFLICT, ASSISTANT_SESSION_PENDING, type AssistantRequest, type AssistantSnapshot } from "@axo/protocol";

export type AssistantRef = NonNullable<AssistantSnapshot["session"]>;

export const cloudProviderMessage = "Connect a cloud provider in Settings → Providers to use Axo Cloud.";

// Cloud's no-provider response is distinct from a physical host's provider sign-in error.
export function cloudProviderRequired(host: { hostKind: string }, error: unknown): boolean {
  return host.hostKind === "cloud" && error instanceof AxoRpcError && error.code === -32010;
}

/** Claim before creating anything on a host. Only the bound session may receive a prompt. */
export async function prepareAssistant(
  request: (params: AssistantRequest) => Promise<AssistantSnapshot>,
  token: string,
  create: () => Promise<AssistantRef>,
): Promise<{ session: AssistantRef; created: boolean }> {
  const claim = await request({ op: "claim", token });
  if (claim.session) return { session: claim.session, created: false };
  if (!claim.claimed) throw new Error("The assistant is starting on another device.");
  try {
    const session = await create();
    for (const delay of [0, 150, 500, 1000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        const bound = await request({ op: "bind", token, ...session });
        if (bound.session?.hostId !== session.hostId || bound.session.sessionId !== session.sessionId)
          throw new Error("The assistant changed on another device.");
        return { session, created: true };
      } catch (error) {
        if (!(error instanceof AxoRpcError && error.code === ASSISTANT_SESSION_PENDING)) throw error;
      }
    }
    throw new Error("The new session is still syncing. Try again in a moment.");
  } catch (error) {
    // A lost connection leaves a bounded lease. Never undo a confirmed binding.
    await request({ op: "release", token }).catch(() => {});
    throw error;
  }
}

export function assistantFailure(error: unknown): string {
  if (error instanceof AxoRpcError && error.code === ASSISTANT_CONFLICT)
    return "Axo is starting on another device. Try again in a moment.";
  return "Could not open the assistant. " + (error instanceof Error ? error.message : "Check your connection and try again.");
}
