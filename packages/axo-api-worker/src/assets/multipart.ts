import { ASSET_LIMITS, type Asset } from "@axo/protocol";
import type { Reservation, ReserveInput } from "./reservation";
import { assetKey } from "./keys";

export type UploadAction = { kind: "part"; number: number } | { kind: "status" } | { kind: "abort" } | { kind: "complete" };
type Index = {
  reserve(account: string, input: ReserveInput): Promise<Reservation>;
  head(account: string, hash: string): Promise<Asset | null>;
};
type Session = { hash: string; id: string; r2: string; size: number; state: string; reserved_until: number | null };
const partBytes = ASSET_LIMITS.uploadPartBytes;
/** Workers' streaming digest; not in every TypeScript lib the Worker is checked against. */
type DigestStreamConstructor = new (algorithm: string) => WritableStream<ArrayBuffer | ArrayBufferView> & { readonly digest: Promise<ArrayBuffer> };
const { DigestStream } = crypto as unknown as { DigestStream: DigestStreamConstructor };
const reply = (body: unknown, status = 200) => Response.json(body, {status, headers: {"Cache-Control": "no-store"}});
const missing = () => reply({code: "notFound"}, 404);
const busy = () => reply({error: "The upload is busy; try again", code: "busy"}, 409);
const invalidPart = () => reply({error: "Wrong part number or length", code: "invalid"}, 400);
const empty = () => new Response(null, {status: 204});

/** Owned by one account DO. The reservation keeps an unverified object invisible. An R2
 * completion can outlive its request: the server-owned upload ID on the object lets a retry
 * verify it, or expiry remove it, before releasing the hash for another writer. */
export class MultipartUploads {
  private readonly writing = new Set<string>();

  constructor(private readonly sql: SqlStorage, private readonly bucket: R2Bucket, private readonly index: Index) {
    sql.exec("CREATE TABLE IF NOT EXISTS uploads (hash TEXT PRIMARY KEY, id TEXT NOT NULL, r2 TEXT NOT NULL, version INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS upload_parts (hash TEXT NOT NULL, number INTEGER NOT NULL, etag TEXT NOT NULL, PRIMARY KEY(hash, number))");
  }

  private async exclusive(hash: string, work: () => Promise<Response>) {
    if (this.writing.has(hash)) return busy();
    this.writing.add(hash);
    try { return await work(); } finally { this.writing.delete(hash); }
  }

  async start(account: string, input: ReserveInput) {
    return this.exclusive(input.hash, async () => {
      const previous = this.session(input.hash);
      if (previous?.state === "reserved" && Number(previous.reserved_until) <= Date.now()) await this.discard(account, previous);
      const result = await this.index.reserve(account, input);
      if (result.answer === "busy") return busy();
      if (result.answer === "exists") return reply(result.asset);
      if (result.answer === "quota") return reply({error: "The account's assets are full", code: "quota"}, 413);
      const uploadId = crypto.randomUUID();
      const r2 = await this.bucket.createMultipartUpload(assetKey(account, input.hash), {
        httpMetadata: {contentType: input.type}, customMetadata: {uploadId},
      });
      // If creation was delayed beyond reservation expiry, never adopt an old handle.
      const live = this.sql.exec("SELECT 1 FROM assets WHERE hash = ? AND state = 'reserved' AND version = ? AND reserved_until > ?", input.hash, result.version, Date.now()).toArray();
      if (!live.length) { await r2.abort(); return missing(); }
      this.sql.exec("DELETE FROM upload_parts WHERE hash = ?", input.hash);
      this.sql.exec("INSERT OR REPLACE INTO uploads VALUES (?, ?, ?, ?)", input.hash, uploadId, r2.uploadId, result.version);
      return reply({uploadId, partBytes, parts: Math.ceil(input.size / partBytes)}, 201);
    });
  }

  private session(hash: string) {
    return this.sql.exec<Session>(`SELECT hash, id, r2, size, state, reserved_until FROM uploads
      JOIN assets USING (hash, version) WHERE hash = ?`, hash).toArray()[0];
  }

  async run(account: string, hash: string, id: string, action: UploadAction, body: ReadableStream | null, length: string | null) {
    if (action.kind === "status") {
      const session = this.session(hash);
      if (session?.id !== id || session.state !== "reserved" || Number(session.reserved_until) <= Date.now()) return missing();
      return reply({uploadId: id, size: session.size, partBytes, parts: Math.ceil(session.size / partBytes),
        received: this.parts(hash).map(p => p.partNumber)});
    }
    return this.exclusive(hash, async () => {
      const session = this.session(hash);
      if (!session || session.id !== id) return missing();
      if (session.state === "ready" && action.kind === "complete") return reply(await this.index.head(account, hash));
      if (session.state !== "reserved") return missing();
      if (Number(session.reserved_until) <= Date.now()) { await this.discard(account, session); return missing(); }
      const handle = this.bucket.resumeMultipartUpload(assetKey(account, hash), session.r2);
      switch (action.kind) {
        case "abort": await this.discard(account, session); return empty();
        case "part": return this.part(session, handle, action.number, body, length);
        case "complete": return this.complete(account, session, handle);
      }
    });
  }

  private parts(hash: string) {
    return this.sql.exec<{partNumber: number; etag: string}>("SELECT number AS partNumber, etag FROM upload_parts WHERE hash = ? ORDER BY number", hash).toArray();
  }

  private async part(session: Session, handle: R2MultipartUpload, n: number, body: ReadableStream | null, length: string | null) {
    const expected = Math.min(partBytes, session.size - (n - 1) * partBytes);
    if (!body || !Number.isSafeInteger(n) || n < 1 || expected <= 0 || (length !== null && Number(length) !== expected)) return invalidPart();
    // Enforce the actual stream length too; RPC/HTTP callers needn't supply Content-Length.
    const stream = new FixedLengthStream(expected);
    const upload = handle.uploadPart(n, stream.readable).catch(async error => {
      await stream.readable.cancel(error).catch(() => {});
      throw error;
    });
    const [pipe, stored] = await Promise.allSettled([body.pipeTo(stream.writable), upload]);
    if (pipe.status === "rejected") return invalidPart();
    if (stored.status === "rejected") throw stored.reason;
    this.sql.exec("INSERT OR REPLACE INTO upload_parts VALUES (?, ?, ?)", session.hash, n, stored.value.etag);
    this.sql.exec("UPDATE assets SET reserved_until = ? WHERE hash = ?", Date.now() + ASSET_LIMITS.reservationMs, session.hash);
    return reply({part: n});
  }

  private async complete(account: string, session: Session, handle: R2MultipartUpload) {
    const key = assetKey(account, session.hash);
    const parts = this.parts(session.hash);
    if (parts.length !== Math.ceil(session.size / partBytes)) return reply({error: "Upload is missing parts", code: "invalid"}, 409);
    if ((await this.bucket.head(key))?.customMetadata?.uploadId !== session.id) await handle.complete(parts);
    const object = await this.bucket.get(key);
    if (!object || object.customMetadata?.uploadId !== session.id) throw new Error("Completed upload unavailable");
    const digest = new DigestStream("SHA-256");
    await object.body.pipeTo(digest);
    const actual = Array.from(new Uint8Array(await digest.digest), b => b.toString(16).padStart(2, "0")).join("");
    if (object.size !== session.size || actual !== session.hash) {
      await this.bucket.delete(key);
      this.release(session.hash);
      return reply({error: "The bytes don't match the declared asset", code: "mismatch"}, 400);
    }
    this.sql.exec("DELETE FROM upload_parts WHERE hash = ?", session.hash);
    this.sql.exec("UPDATE assets SET state = 'ready', reserved_until = NULL WHERE hash = ?", session.hash);
    return reply(await this.index.head(account, session.hash), 201);
  }

  async expire(account: string, now: number) {
    const expired = this.sql.exec<{hash: string}>(`SELECT hash FROM uploads JOIN assets USING(hash, version)
      WHERE state = 'reserved' AND reserved_until <= ? LIMIT 32`, now).toArray();
    for (const {hash} of expired) {
      try {
        await this.exclusive(hash, async () => {
          const current = this.session(hash);
          if (current?.state === "reserved" && Number(current.reserved_until) <= now) await this.discard(account, current);
          return empty();
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "assets.upload_expire_failed", accountId: account, hash, error: String(error) }));
      }
    }
  }

  private async discard(account: string, session: Session) {
    const key = assetKey(account, session.hash);
    if ((await this.bucket.head(key))?.customMetadata?.uploadId === session.id) {
      await this.bucket.delete(key);
    } else {
      try {
        await this.bucket.resumeMultipartUpload(key, session.r2).abort();
      } catch (error) {
        if (!isMissingMultipartUpload(error)) throw error;
      }
    }
    this.release(session.hash);
  }

  private release(hash: string) {
    this.sql.exec("DELETE FROM upload_parts WHERE hash = ?", hash);
    this.sql.exec("DELETE FROM uploads WHERE hash = ?", hash);
    this.sql.exec("UPDATE assets SET state = 'deleted', reserved_until = NULL WHERE hash = ?", hash);
  }
}

function isMissingMultipartUpload(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 10024 || code === 404 || code === "NoSuchUpload") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /NoSuchUpload|multipart upload does not exist|upload does not exist/i.test(message);
}
