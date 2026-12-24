import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assetTypeOf, cloudProvidersSnapshotSchema, sessionMetadataSchema, type Asset, type ClientRecord, type SessionMetadata } from "@axo/protocol";
import { CloudAgentRuntime, type CloudRuntimeDeps } from "../src/cloud-agent/runtime";
import { sqlStorage } from "./sql-storage";

export function cloudRuntimeFixture(overrides: Partial<CloudRuntimeDeps> = {}) {
  const sql = sqlStorage();
  const accountId = crypto.randomUUID(), hostId = crypto.randomUUID();
  const records = new Map<string, ClientRecord[]>();
  const metadata = new Map<string, SessionMetadata>();
  const storedAssets = new Map<string, { asset: Asset; bytes: Uint8Array }>();
  const background: Promise<unknown>[] = [];
  const events: string[] = [];
  const commits: number[] = [];
  let failAtCount: number | undefined;
  const deps: CloudRuntimeDeps = {
    sql, accountId, hostId, env: {} as Env, exports: {} as Cloudflare.Exports,
    account: {
      cloudProviderRequest: async () => cloudProvidersSnapshotSchema.parse({ providers: [], defaultModel: null }),
      resolveCloudProvider: async () => null,
      recordCloudProviderCooldown: async () => {},
    },
    assets: {
      head: async (hash) => storedAssets.get(hash)?.asset ?? null,
      read: async (hash, offset, length) => {
        const entry = storedAssets.get(hash);
        if (!entry) return null;
        if (offset >= entry.bytes.byteLength) return { asset: entry.asset, bytes: new Uint8Array() };
        return { asset: entry.asset, bytes: entry.bytes.subarray(offset, Math.min(entry.bytes.byteLength, offset + length)) };
      },
    },
    metadata: id => metadata.get(id), update: (id, value) => { metadata.set(id, sessionMetadataSchema.parse(value)); },
    progress() {}, status() {}, currentStatus: () => null, workChanged() {}, context: async () => ({ role: "none", revision: 0 }),
    event: value => { events.push(value); }, waitUntil: promise => { background.push(promise); },
    tools: async () => ({ definitions: [], call: async () => "unused" }),
    readSource: async (_host, id, _epoch, through) => (records.get(id) ?? []).slice(0, through),
    transcript: {
      binding: sessionId => ({ accountId, hostId, sessionId }),
      store: id => ({
        head: async () => ({ epoch: 1, count: records.get(id)?.length ?? 0 }) as never,
        read: async (_binding, request) => {
          const all = records.get(id) ?? [];
          const start = request.last ? Math.max(0, all.length - request.last) : request.after ?? 0;
          return { kind: "records", epoch: 1, records: all.slice(start, start + request.limit) } as never;
        },
      }),
      commit: async params => {
        assert.ok(params.records.length > 0 && params.records.length <= 64);
        const all = records.get(params.sessionId) ?? [];
        if (failAtCount !== undefined && all.length === failAtCount) {
          failAtCount = undefined;
          throw new Error("simulated interrupted append");
        }
        assert.equal(params.from, all.length + 1);
        commits.push(params.records.length);
        for (const record of params.records) all.push({ ...record, format: "pi/3", cursor: all.length + 1 });
        records.set(params.sessionId, all);
      },
    },
    ...overrides,
  };
  const runtime = new CloudAgentRuntime(deps);
  return { sql, runtime, deps, records, commits, events, background, hostId, storedAssets,
    putAsset(name: string, mimeType: string, bytes: Uint8Array): Asset {
      const hex = createHash("sha256").update(bytes).digest("hex");
      const asset: Asset = {
        asset: `sha256:${hex}`,
        name,
        mimeType: assetTypeOf(mimeType),
        size: bytes.byteLength,
        createdAt: new Date().toISOString(),
        version: 1,
      };
      storedAssets.set(hex, { asset, bytes });
      return asset;
    },
    deleteAsset(assetRef: string) {
      storedAssets.delete(assetRef.replace(/^sha256:/, ""));
    },
    failAt(count: number) { failAtCount = count; },
    async flush() { for (let i = 0; i < background.length; i++) await background[i]; },
  };
}
