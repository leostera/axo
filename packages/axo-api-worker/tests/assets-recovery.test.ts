import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { harness, root, signInNative, type Harness } from "./harness";

const FAULTY = resolve(root, "packages/axo-api-worker/tests/fixtures/faulty-assets.ts");

type AssetsStub = {
  injectAssetsFaults(f: { failAbortKey?: string | null; noSuchUploadKey?: string | null }): Promise<void>;
  forceState(hash: string, state: string, reservedUntil?: number | null): Promise<void>;
  forceLatePurgeDue(hash: string, at: number): Promise<void>;
  pendingLatePurges(): Promise<number>;
  runAlarm(): Promise<void>;
};

async function assetsStub(h: Harness, accountId: string): Promise<AssetsStub> {
  const ns = (await h.mf.getDurableObjectNamespace("TEST_ASSETS")) as unknown as {
    idFromName(n: string): unknown;
    get(id: unknown): AssetsStub;
  };
  return ns.get(ns.idFromName(`account:${accountId}`));
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

test("alarm recovers an unpinned asset left in deleting after a DO crash/eviction and frees its quota", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const body = "payload-survives-delete-crash";
  const hash = sha256(body);

  const put = await fetch(new URL(`api/v1/account/assets/${hash}`, h.url), {
    method: "PUT",
    headers: { ...session.headers, "Content-Type": "text/plain", "X-Axo-Asset-Name": "crash.txt" },
    body,
  });
  assert.equal(put.status, 201);

  // Simulate DO eviction after SQLite set state = "deleting" and before R2.delete completed.
  const stub = await assetsStub(h, session.accountId);
  await stub.forceState(hash, "deleting", null);

  // Alarm recovery must finish deleting from R2, release the row, and unblock re-upload.
  await stub.runAlarm();

  const list = await (await fetch(new URL("api/v1/account/assets", h.url), { headers: session.headers })).json() as { usage: { assets: number } };
  assert.equal(list.usage.assets, 0, "crash-orphaned deleting row must not leak quota");

  const reupload = await fetch(new URL(`api/v1/account/assets/${hash}`, h.url), {
    method: "PUT",
    headers: { ...session.headers, "Content-Type": "text/plain", "X-Axo-Asset-Name": "crash.txt" },
    body,
  });
  assert.equal(reupload.status, 201, "hash must not stay permanently busy after delete crash recovery");
});

test("a failing R2 abort on one expired multipart upload does not head-of-line block other expirations or late purges in alarm()", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const hashA = sha256("multipart-alpha-body");
  const hashB = sha256("multipart-bravo-body");

  for (const [hash, size] of [[hashA, 20], [hashB, 20]] as const) {
    const start = await fetch(new URL(`api/v1/account/assets/${hash}/uploads`, h.url), {
      method: "POST",
      headers: { ...session.headers, "Content-Type": "application/octet-stream", "X-Axo-Asset-Name": "part.bin" },
      body: JSON.stringify({ size }),
    });
    assert.equal(start.status, 201, await start.clone().text());
  }

  const stub = await assetsStub(h, session.accountId);
  const past = Date.now() - 60_000;
  await stub.forceState(hashA, "reserved", past);
  await stub.forceState(hashB, "reserved", past);
  await stub.forceLatePurgeDue(sha256("purged"), past);
  await stub.injectAssetsFaults({ failAbortKey: `accounts/${session.accountId}/${hashA}` });

  // First alarm: hashA abort fails transiently, yet hashB expiration and late_purges must still complete!
  await stub.runAlarm();
  assert.equal(await stub.pendingLatePurges(), 0, "late_purges must not be blocked by a failing upload abort");

  // hashB is already released and can be re-uploaded immediately.
  const reuploadB = await fetch(new URL(`api/v1/account/assets/${hashB}`, h.url), {
    method: "PUT",
    headers: { ...session.headers, "Content-Type": "application/octet-stream", "X-Axo-Asset-Name": "b.bin" },
    body: "multipart-bravo-body",
  });
  assert.equal(reuploadB.status, 201);
});

test("an expired multipart upload whose R2 upload already vanished (NoSuchUpload) releases cleanly instead of permanently bricking the hash", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const body = "multipart-missing-in-r2";
  const hash = sha256(body);

  const start = await fetch(new URL(`api/v1/account/assets/${hash}/uploads`, h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/octet-stream", "X-Axo-Asset-Name": "gone.bin" },
    body: JSON.stringify({ size: body.length }),
  });
  assert.equal(start.status, 201, await start.clone().text());

  const stub = await assetsStub(h, session.accountId);
  await stub.forceState(hash, "reserved", Date.now() - 60_000);
  await stub.injectAssetsFaults({ noSuchUploadKey: `accounts/${session.accountId}/${hash}` });

  await stub.runAlarm();

  const retry = await fetch(new URL(`api/v1/account/assets/${hash}/uploads`, h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/octet-stream", "X-Axo-Asset-Name": "gone.bin" },
    body: JSON.stringify({ size: body.length }),
  });
  assert.equal(retry.status, 201, "hash whose R2 multipart upload vanished must be cleanly released for re-upload");
});
