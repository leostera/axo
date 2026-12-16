import { DurableObject } from "cloudflare:workers";
import { ASSET_LIMITS, assetListSchema, type Asset, type AssetList, type AssetType } from "@axo/protocol";
import type { Reservation, ReserveInput, Commit, Removal } from "./reservation";
import { MultipartUploads, type UploadAction } from "./multipart";
import { verifiedVideo } from "./share-videos";
import type { VideoMime } from "./video-signatures";
import { ownedWidget, publicWidgetKey } from "./widgets";
import { assetCacheTag, assetKey } from "./keys";

/**
 * One account's assets (RFD0030, specs/assets/assets.spock, specs/assets/asset-quota.spock): the index and the quota.
 * R2 holds the bytes. The gateway streams single PUTs; the account DO coordinates multipart writes.
 *
 * An asset is `reserved` while its bytes go to R2, `ready` once committed, `deleting` while R2
 * deletes it and `deleted` after. A `hidden` asset is privately deleted, but retained by share pins.
 * Rows are kept when deleted so versions only grow.
 */

type State = "reserved" | "ready" | "deleting" | "hidden" | "deleted";
type Row = {
  hash: string;
  size: number;
  type: AssetType;
  name: string;
  created_at: number;
  created_by: string;
  state: State;
  version: number;
  reserved_until: number | null;
};

/** What AxoAssetsDO needs from the Worker: R2, and the cached entrypoint to purge. */
type AssetsEnv = { AXO_ASSETS: R2Bucket };
type CachePurger = { purge(hash: string): Promise<boolean> };
type Loopback = { AxoAssetCache?: (options: { props: { accountId: string } }) => CachePurger };

export class AxoAssetsDO extends DurableObject<AssetsEnv> {
  private readonly sql: SqlStorage;
  private readonly uploads: MultipartUploads;
  /** Hashes whose deleteReadyObject() is currently awaiting R2 in this isolate. */
  private readonly deleting = new Set<string>();

  constructor(ctx: DurableObjectState, env: AssetsEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS assets (
      hash TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL,
      created_at INTEGER NOT NULL, created_by TEXT NOT NULL, state TEXT NOT NULL,
      version INTEGER NOT NULL, reserved_until INTEGER)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS video_pins (share TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (share, hash))");
    this.sql.exec("CREATE INDEX IF NOT EXISTS pins_by_hash ON video_pins (hash)");
    this.uploads = new MultipartUploads(this.sql, env.AXO_ASSETS, this);
    // Public copies survive private asset deletion. Count them independently so delete/upload
    // cannot evade the account's bound on permanent publications.
    this.sql.exec("CREATE TABLE IF NOT EXISTS public_widgets (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, host_id TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS assets_by_time ON assets (state, created_at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS late_purges (hash TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  async beginUpload(account: string, input: ReserveInput) {
    this.bind(account);
    return this.uploads.start(account, input);
  }

  async uploadAction(account: string, hash: string, id: string, action: UploadAction, body: ReadableStream | null, length: string | null) {
    this.bind(account);
    return this.uploads.run(account, hash, id, action, body, length);
  }

  /** Reserves an upload against the quota, or answers that it is already here, busy or over quota. */
  async reserve(accountId: string, input: ReserveInput, now = Date.now()): Promise<Reservation> {
    this.bind(accountId);
    this.releaseExpired(now);
    const row = this.row(input.hash);
    if (row?.state === "ready") {
      // Keep the complete receipt valid across deduplicated puts, but not across deletion.
      this.sql.exec("UPDATE uploads SET version = version + 1 WHERE hash = ? AND version = ?", input.hash, row.version);
      this.sql.exec("UPDATE assets SET version = version + 1 WHERE hash = ?", input.hash);
      return { answer: "exists", asset: toAsset({ ...row, version: row.version + 1 }) };
    }
    if (row?.state === "reserved" || row?.state === "deleting") return { answer: "busy" };
    const usage = this.usage();
    if (usage.assets >= ASSET_LIMITS.accountAssets)
      return { answer: "quota" };
    if (row?.state === "hidden") {
      // The verified bytes never moved. Preserve their metadata, and charge one ready asset again.
      this.sql.exec("UPDATE assets SET state = 'ready', version = version + 1 WHERE hash = ?", input.hash);
      return { answer: "exists", asset: toAsset({ ...row, version: row.version + 1 }) };
    }
    const version = (row?.version ?? 0) + 1;
    this.sql.exec(`INSERT INTO assets (hash, size, type, name, created_at, created_by, state, version, reserved_until)
      VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
      ON CONFLICT (hash) DO UPDATE SET size = excluded.size, type = excluded.type, name = excluded.name,
        created_at = excluded.created_at, created_by = excluded.created_by, state = 'reserved',
        version = excluded.version, reserved_until = excluded.reserved_until`,
      input.hash, input.size, input.type, input.name, now, input.createdBy, version, now + ASSET_LIMITS.reservationMs);
    await this.schedule();
    return { answer: "reserved", version };
  }

  /**
   * Marks a reserved upload ready once its bytes are in R2, or releases it. A reservation the
   * alarm already released can't be committed: the upload fails rather than vanish later.
   */
  async commit(accountId: string, hash: string, version: number, stored: boolean, now = Date.now()): Promise<Commit> {
    this.bind(accountId);
    const row = this.row(hash);
    if (row?.version !== version) return { ok: false };
    if (row.state !== "reserved" || (row.reserved_until ?? 0) <= now) {
      if (row?.state === "reserved") this.sql.exec("UPDATE assets SET state = 'deleted', reserved_until = NULL WHERE hash = ?", hash);
      return { ok: false };
    }
    if (!stored) {
      this.sql.exec("UPDATE assets SET state = 'deleted', reserved_until = NULL WHERE hash = ?", hash);
      return { ok: false };
    }
    this.sql.exec("UPDATE assets SET state = 'ready', reserved_until = NULL WHERE hash = ?", hash);
    return { ok: true, asset: toAsset({ ...row, state: "ready" }) };
  }

  async publishWidget(accountId: string, hostId: string, hash: string): Promise<"published" | "missing" | "quota"> {
    const source = await ownedWidget(this.env.AXO_ASSETS, accountId, hash, await this.head(accountId, hash));
    if (!source) return "missing";
    const existing = this.sql.exec("SELECT 1 FROM public_widgets WHERE hash = ?", hash).toArray().length;
    if (!existing) {
      const usage = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM public_widgets").one();
      if (usage.count >= ASSET_LIMITS.accountAssets) return "quota";
      this.sql.exec("INSERT INTO public_widgets VALUES (?, ?, ?)", hash, source.size, hostId);
    }
    // Reserve before writing. An interrupted put stays charged, and retrying the hash is free.
    await this.env.AXO_ASSETS.put(publicWidgetKey(hash), source.body, { sha256: hash });
    return "published";
  }

  async pinVideo(accountId: string, share: string, hash: string, mime: VideoMime, size: number): Promise<boolean> {
    this.bind(accountId);
    if (this.sql.exec("SELECT 1 FROM video_pins WHERE share = ? AND hash = ?", share, hash).toArray().length) return true;
    const asset = await this.head(accountId, hash);
    if (!asset || !await verifiedVideo(this.env.AXO_ASSETS, accountId, hash, asset, mime, size)) return false;
    // head/signature inspection crossed an R2 await. Only pin the same still-ready version.
    const row = this.row(hash);
    if (row?.state !== "ready" || row.version !== asset.version) return false;
    this.sql.exec("INSERT OR IGNORE INTO video_pins VALUES (?, ?)", share, hash);
    return true;
  }

  async unpinShare(accountId: string, share: string): Promise<void> {
    this.bind(accountId);
    const pins = this.sql.exec<{ hash: string }>("SELECT hash FROM video_pins WHERE share = ?", share).toArray();
    for (const { hash } of pins) {
      const row = this.row(hash);
      const otherPin = this.sql.exec("SELECT 1 FROM video_pins WHERE hash = ? AND share != ? LIMIT 1", hash, share).toArray().length;
      if (!otherPin && (row?.state === "hidden" || row?.state === "deleting")) {
        // Keep the pin until R2 acknowledges deletion. A retry after a crash finishes this delete.
        this.sql.exec("UPDATE assets SET state = 'deleting' WHERE hash = ?", hash);
        await this.env.AXO_ASSETS.delete(assetKey(accountId, hash));
        this.sql.exec("UPDATE assets SET state = 'deleted' WHERE hash = ?", hash);
      }
      this.sql.exec("DELETE FROM video_pins WHERE share = ? AND hash = ?", share, hash);
    }
  }

  /** A ready asset, or null. */
  async head(accountId: string, hash: string): Promise<Asset | null> {
    this.bind(accountId);
    const row = this.row(hash);
    return row?.state === "ready" ? toAsset(row) : null;
  }

  /** The account's ready assets, newest first. */
  async list(accountId: string, before: number | null, limit: number = ASSET_LIMITS.pageSize): Promise<AssetList> {
    this.bind(accountId);
    const size = Math.max(1, Math.min(limit, ASSET_LIMITS.pageSize));
    const rows = this.sql.exec<Row>(
      `SELECT * FROM assets WHERE state = 'ready' AND created_at < ? ORDER BY created_at DESC, hash LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER, size + 1,
    ).toArray();
    const page = rows.slice(0, size);
    const next = rows.length > size ? String(page.at(-1)!.created_at) : null;
    return assetListSchema.parse({ assets: page.map(toAsset), next, usage: this.usage() });
  }

  /**
   * Deletes the version the person saw. The asset is `deleting` until R2 has deleted its bytes,
   * so a re-upload can't commit bytes that the delete then removes. Then its cache tag is purged,
   * now and again later, for a read that stored it after the first purge.
   */
  async remove(accountId: string, hash: string, version: number, now = Date.now()): Promise<Removal> {
    this.bind(accountId);
    const row = this.row(hash);
    if (row?.state === "deleting" || row?.state === "reserved") return "busy";
    if (row?.state !== "ready") return "notFound";
    if (row.version !== version) return "conflict";
    if (this.sql.exec("SELECT 1 FROM video_pins WHERE hash = ? LIMIT 1", hash).toArray().length) {
      this.sql.exec("UPDATE assets SET state = 'hidden' WHERE hash = ?", hash);
    } else {
      await this.deleteReadyObject(accountId, hash);
    }
    this.sql.exec("INSERT INTO late_purges (hash, at) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET at = excluded.at",
      hash, now + ASSET_LIMITS.latePurgeMs);
    await this.schedule();
    await this.purge(accountId, hash);
    return "deleted";
  }

  private async deleteReadyObject(accountId: string, hash: string) {
    this.deleting.add(hash);
    this.sql.exec("UPDATE assets SET state = 'deleting' WHERE hash = ?", hash);
    try {
      await this.schedule();
      await this.env.AXO_ASSETS.delete(assetKey(accountId, hash));
    } catch (error) {
      this.sql.exec("UPDATE assets SET state = 'ready' WHERE hash = ? AND state = 'deleting'", hash);
      throw error;
    } finally {
      this.deleting.delete(hash);
    }
    this.sql.exec("UPDATE assets SET state = 'deleted' WHERE hash = ? AND state = 'deleting'", hash);
  }

  /** Finishes unpinned deletes whose isolate crashed or evicted while awaiting R2.delete(). */
  private async recoverOrphanedDeletes(accountId: string, now: number): Promise<void> {
    const orphaned = this.sql.exec<{ hash: string }>(
      `SELECT hash FROM assets WHERE state = 'deleting'
        AND NOT EXISTS (SELECT 1 FROM video_pins WHERE video_pins.hash = assets.hash) LIMIT 32`,
    ).toArray();
    for (const { hash } of orphaned) {
      if (this.deleting.has(hash)) continue;
      this.deleting.add(hash);
      try {
        await this.env.AXO_ASSETS.delete(assetKey(accountId, hash));
        this.sql.exec("UPDATE assets SET state = 'deleted', reserved_until = NULL WHERE hash = ? AND state = 'deleting'", hash);
        this.sql.exec("INSERT INTO late_purges (hash, at) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET at = excluded.at",
          hash, now + ASSET_LIMITS.latePurgeMs);
        await this.purge(accountId, hash);
      } catch (error) {
        console.error(JSON.stringify({ event: "assets.delete_recovery_failed", accountId, hash, error: String(error) }));
      } finally {
        this.deleting.delete(hash);
      }
    }
  }

  /** Releases reservations past their time, finishes crashed deletes, and runs due purges. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    this.releaseExpired(now);
    const accountId = this.account();
    if (accountId) {
      await this.recoverOrphanedDeletes(accountId, now);
      await this.uploads.expire(accountId, now);
    }
    const due = this.sql.exec<{ hash: string }>("SELECT hash FROM late_purges WHERE at <= ?", now).toArray();
    for (const { hash } of due) {
      if (accountId && !(await this.purge(accountId, hash))) continue;
      this.sql.exec("DELETE FROM late_purges WHERE hash = ? AND at <= ?", hash, now);
    }
    await this.schedule();
  }

  private releaseExpired(now: number): void {
    this.sql.exec("UPDATE assets SET state = 'deleted', reserved_until = NULL WHERE state = 'reserved' AND reserved_until <= ? AND NOT EXISTS (SELECT 1 FROM uploads WHERE uploads.hash = assets.hash AND uploads.version = assets.version)", now);
  }

  /** Sets the alarm for the next reservation to expire, crashed delete to finish, or purge to run. */
  private async schedule(): Promise<void> {
    const now = Date.now();
    const next = this.sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT reserved_until AS at FROM assets WHERE state = 'reserved'
      UNION ALL SELECT ? AS at FROM assets WHERE state = 'deleting'
        AND NOT EXISTS (SELECT 1 FROM video_pins WHERE video_pins.hash = assets.hash)
      UNION ALL SELECT at FROM late_purges)`, now + 1_000).one().at;
    if (next === null) return;
    const current = await this.ctx.storage.getAlarm();
    // A failed purge leaves its row due: try again in a minute rather than spin.
    const at = Math.max(next, Date.now() + 1_000);
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private async purge(accountId: string, hash: string): Promise<boolean> {
    const exports = this.ctx.exports as unknown as Loopback;
    if (!exports.AxoAssetCache) return true;
    try {
      return await exports.AxoAssetCache({ props: { accountId } }).purge(hash);
    } catch (error) {
      console.error(JSON.stringify({ event: "assets.purge_failed", accountId, tag: assetCacheTag(accountId, hash), error: String(error) }));
      return false;
    }
  }

  private usage(): { bytes: number; assets: number } {
    const row = this.sql.exec<{ bytes: number | null; assets: number }>(
      "SELECT SUM(size) AS bytes, COUNT(*) AS assets FROM assets WHERE state IN ('reserved', 'ready', 'deleting')",
    ).one();
    return { bytes: row.bytes ?? 0, assets: row.assets };
  }

  private row(hash: string): Row | null {
    return this.sql.exec<Row>("SELECT * FROM assets WHERE hash = ?", hash).toArray()[0] ?? null;
  }

  /** This object belongs to one account: the first call records it, and any other is refused. */
  private bind(accountId: string): void {
    if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error("invalid account");
    const known = this.account();
    if (known === null) this.sql.exec("INSERT INTO meta (key, value) VALUES ('account', ?)", accountId);
    else if (known !== accountId) throw new Error("this AxoAssetsDO belongs to another account");
  }

  private account(): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'account'").toArray()[0]?.value ?? null;
  }
}

function toAsset(row: Row): Asset {
  return {
    asset: `sha256:${row.hash}`,
    name: row.name,
    mimeType: row.type,
    size: row.size,
    createdAt: new Date(row.created_at).toISOString(),
    version: row.version,
  };
}
