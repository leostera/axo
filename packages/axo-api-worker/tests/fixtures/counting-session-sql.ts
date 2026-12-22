/**
 * Test fixture subclassing `AxoSessionDO` to measure exact workerd SQLite `rowsRead`,
 * `rowsWritten`, alarm count, and elapsed time per RPC call across DO evictions.
 */
import { AxoSessionDO as ReleaseSessionDO } from "../../src/session-store";

export * from "../../src/index";
export { default } from "../../src/index";

export type SqlMetrics = {
  calls: number;
  queries: number;
  rowsRead: number;
  rowsWritten: number;
  alarms: number;
  elapsedMs: number;
};

type CursorLike = {
  readonly rowsRead: number;
  readonly rowsWritten: number;
};

export class AxoSessionDO extends ReleaseSessionDO {
  private readonly cursors: CursorLike[] = [];
  private totals: SqlMetrics = { calls: 0, queries: 0, rowsRead: 0, rowsWritten: 0, alarms: 0, elapsedMs: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    const cursors: CursorLike[] = [];
    const sql = ctx.storage.sql;
    const rawExec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      writable: true,
      value: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
        const cursor = rawExec<T>(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
    super(ctx, env);
    this.cursors = cursors;
    // Discard constructor/migration counts so tests measure steady-state & cold RPCs explicitly.
    this.drainCursors();
  }

  private drainCursors(): { queries: number; rowsRead: number; rowsWritten: number } {
    let rowsRead = 0;
    let rowsWritten = 0;
    const queries = this.cursors.length;
    for (const cursor of this.cursors) {
      rowsRead += cursor.rowsRead;
      rowsWritten += cursor.rowsWritten;
    }
    this.cursors.length = 0;
    return { queries, rowsRead, rowsWritten };
  }

  private async measure<T>(fn: () => Promise<T>, isAlarm = false): Promise<T> {
    this.drainCursors();
    const start = performance.now();
    try {
      return await fn();
    } finally {
      const elapsedMs = performance.now() - start;
      const { queries, rowsRead, rowsWritten } = this.drainCursors();
      this.totals.calls += isAlarm ? 0 : 1;
      this.totals.alarms += isAlarm ? 1 : 0;
      this.totals.queries += queries;
      this.totals.rowsRead += rowsRead;
      this.totals.rowsWritten += rowsWritten;
      this.totals.elapsedMs += elapsedMs;
    }
  }

  async metrics(reset = false): Promise<SqlMetrics> {
    // Capture any queries executed outside a wrapped RPC (e.g. constructor wake-up before first call).
    const snapshot = { ...this.totals };
    if (reset) this.totals = { calls: 0, queries: 0, rowsRead: 0, rowsWritten: 0, alarms: 0, elapsedMs: 0 };
    return snapshot;
  }

  override async syncHead(...args: Parameters<ReleaseSessionDO["syncHead"]>): ReturnType<ReleaseSessionDO["syncHead"]> {
    return this.measure(() => super.syncHead(...args));
  }

  override async head(...args: Parameters<ReleaseSessionDO["head"]>): ReturnType<ReleaseSessionDO["head"]> {
    return this.measure(() => super.head(...args));
  }

  override async usage(...args: Parameters<ReleaseSessionDO["usage"]>): ReturnType<ReleaseSessionDO["usage"]> {
    return this.measure(() => super.usage(...args));
  }

  override async append(...args: Parameters<ReleaseSessionDO["append"]>): ReturnType<ReleaseSessionDO["append"]> {
    return this.measure(() => super.append(...args));
  }

  override async read(...args: Parameters<ReleaseSessionDO["read"]>): ReturnType<ReleaseSessionDO["read"]> {
    return this.measure(() => super.read(...args));
  }

  override async truncate(...args: Parameters<ReleaseSessionDO["truncate"]>): ReturnType<ReleaseSessionDO["truncate"]> {
    return this.measure(() => super.truncate(...args));
  }

  override async atxf(...args: Parameters<ReleaseSessionDO["atxf"]>): ReturnType<ReleaseSessionDO["atxf"]> {
    return this.measure(() => super.atxf(...args));
  }

  override async alarm(): Promise<void> {
    return this.measure(() => super.alarm(), true);
  }
}
