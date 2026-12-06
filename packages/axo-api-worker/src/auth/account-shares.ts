import { SHARE_LIMITS, shareSlug, type AccountShare, type SharedSnapshot, type SharePublishResult } from "@axo/protocol";
import { accountAssets } from "../assets/store";
import { ownedWidget, revokedKey, shareWidgetPrefix, snapshotKey } from "../assets/widgets";
import { APP_ORIGIN } from "./config";

export type Publication = SharePublishResult | { refused: string };
type PublicationRow = { share_id: string; slug: string; digest: string; host_id: string; published_at: number };
function result(row: PublicationRow): SharePublishResult {
  return { shareId: row.share_id, url: `${APP_ORIGIN}/s/${row.share_id}/${row.slug}` };
}

/** One copy per distinct widget. Conflicting sizes never silently collapse into one. */
function widgetsOf(snapshot: SharedSnapshot): Map<string, number> | null {
  const sizes = new Map<string, number>();
  let bytes = 0;
  for (const message of snapshot.messages) {
    const page = message.tool?.page;
    if (!page) continue;
    const hash = page.asset.slice("sha256:".length);
    const prior = sizes.get(hash);
    if (prior !== undefined && prior !== page.size) return null;
    if (prior === undefined) bytes += page.size;
    sizes.set(hash, page.size);
    if (sizes.size > SHARE_LIMITS.widgets || bytes > SHARE_LIMITS.widgetBytes) return null;
  }
  return sizes;
}

/** Account DO owns admission, idempotency and deletion. The R2 snapshot is the commit marker;
 * there is no point where a public snapshot references an unstaged widget. */
export class AccountShares {
  private readonly sql: SqlStorage;
  // Serialize share mutations (not other account work) through external R2 I/O.
  private mutations = Promise.resolve();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS shares (
      share_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, bytes INTEGER NOT NULL, published_at INTEGER NOT NULL
    )`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS revoked_publications (publication_id TEXT PRIMARY KEY)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS publications (
      publication_id TEXT PRIMARY KEY, share_id TEXT NOT NULL UNIQUE, slug TEXT NOT NULL, digest TEXT NOT NULL
    )`);
  }

  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(operation);
    this.mutations = next.then(() => {}, () => {});
    return next;
  }

  private previous(publicationId: string): PublicationRow | undefined {
    return this.sql.exec<PublicationRow>("SELECT share_id, slug, digest, host_id, published_at FROM publications JOIN shares USING (share_id) WHERE publication_id = ?", publicationId).toArray()[0];
  }

  async lookup(publicationId: string): Promise<SharePublishResult | null> {
    const row = this.previous(publicationId);
    if (!row || !await this.env.PUBLIC_SESSIONS.head(snapshotKey(row.share_id))) return null;
    return await this.env.PUBLIC_SESSIONS.head(revokedKey(row.share_id)) ? null : result(row);
  }

  async publish(accountId: string, hostId: string, snapshot: SharedSnapshot): Promise<Publication> {
    const body = new TextEncoder().encode(JSON.stringify(snapshot));
    if (body.byteLength > SHARE_LIMITS.snapshotBytes) return { refused: "The conversation is too large to share" };
    const widgets = widgetsOf(snapshot);
    if (!widgets) return { refused: "The conversation's widgets exceed the share limits or disagree on size" };
    const bucket = this.env.PUBLIC_SESSIONS;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), b => b.toString(16).padStart(2, "0")).join("");
    const previous = snapshot.publicationId ? this.previous(snapshot.publicationId) : undefined;
    if (snapshot.publicationId && this.sql.exec("SELECT 1 FROM revoked_publications WHERE publication_id = ?", snapshot.publicationId).toArray().length)
      return { refused: "This publication has been revoked" };
    if (previous && previous.digest !== digest) return { refused: "This publication ID belongs to a different snapshot" };
    if (previous && await bucket.head(snapshotKey(previous.share_id))) return result(previous);

    const assets = accountAssets(this.env.AXO_ASSETS, this.ctx.exports.AxoAssetsDO, accountId);
    if (!previous) {
      // Reject bad references before reserving anything. The copy rechecks ownership and size.
      for (const [hash, size] of widgets) {
        const asset = await assets.head(hash);
        if (!asset || asset.mimeType !== "text/html" || asset.size !== size) return { refused: "A referenced widget is unavailable" };
      }
    }
    const total = [...widgets.values()].reduce((a, b) => a + b, body.byteLength);
    const reservation = previous ?? this.reserve(hostId, snapshot, digest, total);
    if ("refused" in reservation) return reservation;
    for (const [hash, size] of widgets) {
      const key = shareWidgetPrefix(reservation.share_id) + hash;
      if (previous && (await bucket.head(key))?.size === size) continue;
      const source = await ownedWidget(this.env.AXO_ASSETS, accountId, hash, await assets.head(hash), size);
      if (!source) return { refused: "A referenced widget is unavailable" };
      await bucket.put(key, source.body, { sha256: hash });
    }
    // A lost ack does not prove failure. Keep the reservation, its ID and staged bytes:
    // concurrent late writes and retries can only write the same bytes under the same keys.
    await bucket.put(snapshotKey(reservation.share_id), body, {
      sha256: digest,
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { principal: accountId, hostId: reservation.host_id, publishedAt: new Date(reservation.published_at).toISOString() },
    });
    return result(reservation);
  }

  private reserve(hostId: string, snapshot: SharedSnapshot, digest: string, total: number): PublicationRow | { refused: string } {
    const now = Date.now();
    const kept = this.sql.exec<{ count: number; bytes: number }>("SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM shares").one();
    if (kept.count >= SHARE_LIMITS.perAccount || kept.bytes + total > SHARE_LIMITS.accountBytes)
      return { refused: "The account is full; unpublish some shares first" };
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM shares WHERE published_at > ?", now - 3600_000).one().n >= SHARE_LIMITS.perHour)
      return { refused: "The account has reached its hourly share limit" };

    const id = newShareId();
    const slug = shareSlug(snapshot.title);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO shares (share_id, host_id, bytes, published_at) VALUES (?, ?, ?, ?)", id, hostId, total, now);
      if (snapshot.publicationId) this.sql.exec("INSERT INTO publications VALUES (?, ?, ?, ?)", snapshot.publicationId, id, slug, digest);
    });
    return { share_id: id, slug, digest, host_id: hostId, published_at: now };
  }

  list(): { shares: AccountShare[] } {
    const rows = this.sql.exec<{ share_id: string; host_id: string; bytes: number; published_at: number }>(
      "SELECT * FROM shares ORDER BY published_at DESC, share_id").toArray();
    return { shares: rows.map(row => ({ shareId: row.share_id, hostId: row.host_id, bytes: row.bytes, publishedAt: new Date(row.published_at).toISOString() })) };
  }

  async remove(accountId: string, id: string): Promise<boolean> {
    const bucket = this.env.PUBLIC_SESSIONS;
    const key = snapshotKey(id);
    const listed = this.sql.exec("SELECT 1 FROM shares WHERE share_id = ?", id).toArray().length > 0;
    // A share published before the account had an index has only its R2 provenance.
    if (!listed && (await bucket.head(key))?.customMetadata?.principal !== accountId) return false;
    // An old confirmed request must not resurrect a share the person has since removed.
    this.sql.exec("INSERT OR IGNORE INTO revoked_publications SELECT publication_id FROM publications WHERE share_id = ?", id);
    await bucket.put(revokedKey(id), "");
    await this.discard(id);
    return true;
  }

  private async discard(id: string): Promise<void> {
    const bucket = this.env.PUBLIC_SESSIONS;
    await bucket.delete(snapshotKey(id));
    const copies = await bucket.list({ prefix: shareWidgetPrefix(id) });
    if (copies.objects.length) await bucket.delete(copies.objects.map(object => object.key));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM publications WHERE share_id = ?", id);
      this.sql.exec("DELETE FROM shares WHERE share_id = ?", id);
    });
  }
}

/** 128 random bits, URL-safe: what makes a share link unguessable. */
function newShareId(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
