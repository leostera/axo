/**
 * Worker test fixture that instruments real workerd SQLite `rowsRead`, `rowsWritten`, SQL query
 * counts, and `setAlarm` calls on `AxoHostDO` and `AxoClientDO` — including async timer callbacks
 * (`flushNotices`, `saveProgress`) and `waitUntil` tasks — keyed by per-DO storage identity.
 */
import { AxoHostDO as BaseHostDO } from "../../src/host-do";
import { AxoClientDO as BaseClientDO } from "../../src/client-do";

export * from "../../src/index";
export { default } from "../../src/index";

export type SqlMetrics = {
  queries: number;
  rowsRead: number;
  rowsWritten: number;
  setAlarms: number;
  byPrefix: Record<string, { queries: number; rowsRead: number; rowsWritten: number }>;
};

const emptyMetrics = (): SqlMetrics => ({
  queries: 0,
  rowsRead: 0,
  rowsWritten: 0,
  setAlarms: 0,
  byPrefix: {},
});

const sqlMetricsMap = new WeakMap<object, SqlMetrics>();
const storageMetricsMap = new WeakMap<object, SqlMetrics>();
let patched = false;

function normalizePrefix(query: string): string {
  return query.trim().replace(/\s+/g, " ").slice(0, 56);
}

function recordCursor<T extends Record<string, SqlStorageValue>>(
  target: SqlMetrics,
  query: string,
  cursor: SqlStorageCursor<T>,
): SqlStorageCursor<T> {
  const key = normalizePrefix(query);
  const bucket = (target.byPrefix[key] ??= { queries: 0, rowsRead: 0, rowsWritten: 0 });
  target.queries += 1;
  bucket.queries += 1;
  let flushedRead = 0;
  let flushedWritten = 0;
  const flush = () => {
    const readDelta = cursor.rowsRead - flushedRead;
    const writtenDelta = cursor.rowsWritten - flushedWritten;
    if (readDelta > 0) {
      target.rowsRead += readDelta;
      bucket.rowsRead += readDelta;
      flushedRead += readDelta;
    }
    if (writtenDelta > 0) {
      target.rowsWritten += writtenDelta;
      bucket.rowsWritten += writtenDelta;
      flushedWritten += writtenDelta;
    }
  };
  flush();
  return new Proxy(cursor, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (prop === "toArray") {
        return () => {
          const out = obj.toArray();
          flush();
          return out;
        };
      }
      if (prop === "one") {
        return () => {
          const out = obj.one();
          flush();
          return out;
        };
      }
      if (prop === Symbol.iterator) {
        return function* () {
          try {
            yield* obj;
          } finally {
            flush();
          }
        };
      }
      return typeof value === "function" ? value.bind(obj) : value;
    },
  });
}

function attachMetrics(ctx: DurableObjectState): SqlMetrics {
  const metrics = emptyMetrics();
  sqlMetricsMap.set(ctx.storage.sql, metrics);
  storageMetricsMap.set(ctx.storage, metrics);
  if (!patched) {
    patched = true;
    const sqlProto = Object.getPrototypeOf(ctx.storage.sql) as { exec: SqlStorage["exec"] };
    const origExec = sqlProto.exec;
    sqlProto.exec = function <T extends Record<string, SqlStorageValue>>(this: SqlStorage, query: string, ...bindings: unknown[]) {
      const cursor = origExec.call(this, query, ...bindings) as SqlStorageCursor<T>;
      const target = sqlMetricsMap.get(this);
      return target ? recordCursor(target, query, cursor) : cursor;
    };
    const storageProto = Object.getPrototypeOf(ctx.storage) as { setAlarm: DurableObjectStorage["setAlarm"] };
    const origSetAlarm = storageProto.setAlarm;
    storageProto.setAlarm = function (this: DurableObjectStorage, ...args: Parameters<DurableObjectStorage["setAlarm"]>) {
      const target = storageMetricsMap.get(this);
      if (target) target.setAlarms += 1;
      return origSetAlarm.apply(this, args);
    };
  }
  return metrics;
}

function snapshotMetrics(metrics: SqlMetrics, reset: boolean): SqlMetrics {
  const snapshot: SqlMetrics = {
    queries: metrics.queries,
    rowsRead: metrics.rowsRead,
    rowsWritten: metrics.rowsWritten,
    setAlarms: metrics.setAlarms,
    byPrefix: Object.fromEntries(Object.entries(metrics.byPrefix).map(([k, v]) => [k, { ...v }])),
  };
  if (reset) {
    metrics.queries = 0;
    metrics.rowsRead = 0;
    metrics.rowsWritten = 0;
    metrics.setAlarms = 0;
    metrics.byPrefix = {};
  }
  return snapshot;
}

export class AxoHostDO extends BaseHostDO {
  private readonly metrics: SqlMetrics;

  constructor(ctx: DurableObjectState, env: Env) {
    const metrics = attachMetrics(ctx);
    super(ctx, env);
    this.metrics = metrics;
  }

  override fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/_test/metrics") {
      const reset = new URL(request.url).searchParams.get("reset") === "1";
      return Promise.resolve(Response.json(snapshotMetrics(this.metrics, reset)));
    }
    return super.fetch(request);
  }
}

export class AxoClientDO extends BaseClientDO {
  private readonly metrics: SqlMetrics;
  private readonly failNotify: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    const metrics = attachMetrics(ctx);
    super(ctx, env);
    this.metrics = metrics;
    this.failNotify = ctx.id.name?.endsWith(":always-throws") ?? false;
  }

  override async notify(hostId: string, notices: Parameters<BaseClientDO["notify"]>[1]): Promise<boolean> {
    if (this.failNotify) throw new Error("simulated clientDisconnected");
    return super.notify(hostId, notices);
  }

  override fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/_test/metrics") {
      const reset = new URL(request.url).searchParams.get("reset") === "1";
      return Promise.resolve(Response.json(snapshotMetrics(this.metrics, reset)));
    }
    return super.fetch(request);
  }
}
