import { ASSET_LIMITS } from "@axo/protocol";

export const assetSizeError = "Files can be at most 5 GiB.";
const messages: Record<string, string> = {
  mismatch: "The uploaded bytes don't match this file. Try again.",
  quota: "Your account has reached its file limit. Remove an unused asset and try again.",
  tooLarge: assetSizeError,
  busy: "This file is already uploading. Try again shortly.",
};

class UploadError extends Error {
  readonly status: number;
  readonly code: string;
  // Explicit fields: Node's type stripping (the model tests) has no parameter properties.
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Every request, including status and abort, belongs to the same signed-in account. */
export async function request(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { credentials: "include", cache: "no-store", ...init });
  if (response.ok) return response;
  const data = await response.json().catch(() => null) as ErrorBody;
  const code = typeof data?.code === "string" ? data.code : "";
  const detail = typeof data?.error === "string" ? data.error : undefined;
  throw new UploadError(response.status, code, messages[code] ?? detail ?? `Upload failed (${response.status}).`);
}

type Reservation = { id: string; url: string; completing: boolean };
/** Untrusted JSON from the network: read every field through these, then check it. */
type ErrorBody = { code?: unknown; error?: unknown } | null;
type UploadPlan = { uploadId?: unknown; size?: unknown; partBytes?: unknown; parts?: unknown; received?: unknown } | null;

async function receivedParts(reservation: Reservation, size: number, parts: number, signal: AbortSignal): Promise<Set<number>> {
  const status = await (await request(reservation.url, { signal })).json() as UploadPlan;
  const received: unknown = status?.received;
  if (status?.uploadId !== reservation.id || status.size !== size || status.parts !== parts ||
    status.partBytes !== ASSET_LIMITS.uploadPartBytes || !Array.isArray(received) ||
    !received.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= parts)) {
    throw new Error("Could not confirm which parts arrived. Try again.");
  }
  return new Set(received as number[]);
}

/** Lives with just one draft attachment; retries reuse its hash and reservation, never its bytes. */
export class AssetTransfer {
  readonly controller = new AbortController();
  hash?: string;
  private reservation?: Reservation;

  cancel(): void {
    this.controller.abort();
    if (this.reservation) void request(this.reservation.url, { method: "DELETE" }).catch(() => {
      // Offline: the cloud expires the reservation.
    });
  }

  async multipart(url: string, file: Blob, headers: HeadersInit, progress: (label: string) => void): Promise<Response> {
    const signal = this.controller.signal;
    const parts = Math.ceil(file.size / ASSET_LIMITS.uploadPartBytes);
    let received = new Set<number>();
    if (this.reservation) {
      try {
        // A lost response to complete is ambiguous. Complete is idempotent; status need not survive commit.
        if (this.reservation.completing) return await this.complete(this.reservation, progress);
        received = await receivedParts(this.reservation, file.size, parts, signal);
      } catch (error) {
        if (!(error instanceof UploadError && error.status === 404)) throw error;
        this.reservation = undefined; // Expired; reserve again for the same verified hash.
      }
    }
    if (!this.reservation) {
      const start = await request(`${url}/uploads`, { method: "POST", headers, body: JSON.stringify({ size: file.size }), signal });
      if (start.status === 200) return start;
      const plan = await start.json() as UploadPlan;
      const id = plan?.uploadId;
      if (start.status !== 201 || typeof id !== "string" || !id || /^\.{1,2}$/.test(id) ||
        plan?.partBytes !== ASSET_LIMITS.uploadPartBytes || plan.parts !== parts) throw new Error("Invalid upload plan. Try again.");
      this.reservation = { id, url: `${url}/uploads/${encodeURIComponent(id)}`, completing: false };
    }
    for (let part = 1; part <= parts; part++) {
      if (received.has(part)) continue;
      progress(`Uploading · part ${part} of ${parts}`);
      const offset = (part - 1) * ASSET_LIMITS.uploadPartBytes;
      const body = file.slice(offset, offset + ASSET_LIMITS.uploadPartBytes);
      await request(`${this.reservation.url}/parts/${part}`, { method: "PUT", body, signal });
    }
    return this.complete(this.reservation, progress);
  }

  private async complete(reservation: Reservation, progress: (label: string) => void): Promise<Response> {
    progress("Verifying upload…");
    reservation.completing = true;
    try {
      const response = await request(`${reservation.url}/complete`, { method: "POST", signal: this.controller.signal });
      this.reservation = undefined;
      return response;
    } catch (error) {
      if (error instanceof UploadError && error.code === "mismatch") this.reservation = undefined;
      else if (error instanceof UploadError && error.status === 409) reservation.completing = false;
      throw error;
    }
  }
}
