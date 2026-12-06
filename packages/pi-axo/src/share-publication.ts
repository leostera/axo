import { AxodCallError, callAxod } from "./axod-client.js";
import type { SharedSnapshot } from "./share.js";

export interface Published { shareId: string; url: string }
export const UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const PUBLISH_TIMEOUT_MS = 75_000; // Axod waits up to 60 seconds for the cloud.

function publication(result: unknown): Published {
  const { shareId, url } = (result ?? {}) as Partial<Published>;
  if (typeof shareId === "string" && /^[\w-]{22}$/.test(shareId) && typeof url === "string"
    && new RegExp(`^https://axo\\.leostera\\.dev/s/${shareId}(?:/[a-z0-9-]+)?$`).test(url)) return { shareId, url };
  throw new AxodCallError("Axo answered with an unexpected share", null);
}

export async function publishThroughAxod(socket: string, snapshot: SharedSnapshot, signal?: AbortSignal): Promise<Published> {
  return publication(await callAxod(socket, "axo.session.share", { snapshot }, PUBLISH_TIMEOUT_MS, signal));
}

/** A miss is not proof of failure: a timed-out publish may still be in flight. */
export async function lookup(socket: string, publicationId: string, signal: AbortSignal): Promise<Published | null> {
  const result = await callAxod(socket, "axo.session.share.lookup", { publicationId }, PUBLISH_TIMEOUT_MS, signal);
  return result === null ? null : publication(result);
}

/** Same Session ancestry check as an MCP agent question. Only Axo collects the person's reply. */
export async function approved(socket: string, sessionId: string, message: string, signal: AbortSignal): Promise<boolean> {
  const result = await callAxod(socket, "axo.elicitation.request", {
    sessionId, title: "Publish this conversation?", message,
  }, 330_000, signal);
  const { action, id } = (result ?? {}) as { action?: unknown; id?: unknown };
  if (typeof id !== "string" || !UUID.test(id) || (action !== "accept" && action !== "cancel" && action !== "decline")) {
    throw new Error("Invalid approval response");
  }
  return action === "accept";
}
