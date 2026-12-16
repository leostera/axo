/**
 * Worker fixture subclassing AxoAssetsDO to trigger alarms, simulate DO eviction
 * mid-delete, and inject R2 multipart abort faults under real Miniflare.
 */
import { AxoAssetsDO as ReleaseAssetsDO } from "../../src/assets/assets-do";

export * from "../../src/index";
export { default } from "../../src/index";

type AssetsFaults = {
  failAbortKey: string | null;
  noSuchUploadKey: string | null;
};

export class AxoAssetsDO extends ReleaseAssetsDO {
  private readonly faults: AssetsFaults;
  private readonly rawSql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    const faults: AssetsFaults = { failAbortKey: null, noSuchUploadKey: null };
    const realBucket = env.AXO_ASSETS;
    const wrappedBucket = new Proxy(realBucket, {
      get: (target, prop, receiver) => {
        if (prop === "resumeMultipartUpload") {
          return (key: string, uploadId: string) => {
            const handle = target.resumeMultipartUpload(key, uploadId);
            return new Proxy(handle, {
              get: (hTarget, hProp) => {
                if (hProp === "abort") {
                  return async () => {
                    if (faults.failAbortKey === key) {
                      faults.failAbortKey = null;
                      throw new Error("Transient R2 abort error");
                    }
                    if (faults.noSuchUploadKey === key) {
                      const err = new Error("The specified multipart upload does not exist (NoSuchUpload)");
                      (err as Error & { code?: number }).code = 10024;
                      throw err;
                    }
                    return hTarget.abort();
                  };
                }
                const val = Reflect.get(hTarget, hProp);
                return typeof val === "function" ? val.bind(hTarget) : val;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    super(ctx, { ...env, AXO_ASSETS: wrappedBucket });
    this.faults = faults;
    this.rawSql = ctx.storage.sql;
  }

  async injectAssetsFaults(patch: Partial<AssetsFaults>): Promise<void> {
    Object.assign(this.faults, patch);
  }

  async forceState(hash: string, state: string, reservedUntil: number | null = null): Promise<void> {
    this.rawSql.exec("UPDATE assets SET state = ?, reserved_until = ? WHERE hash = ?", state, reservedUntil, hash);
  }

  async forceLatePurgeDue(hash: string, at: number): Promise<void> {
    this.rawSql.exec("INSERT INTO late_purges (hash, at) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET at = excluded.at", hash, at);
  }

  async pendingLatePurges(): Promise<number> {
    return this.rawSql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM late_purges").one().c;
  }

  async runAlarm(): Promise<void> {
    await this.alarm();
  }
}
