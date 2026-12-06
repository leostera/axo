import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ASSET_LIMITS, assetSchema } from "@axo/protocol";
import { harness, signIn } from "./harness";
import { pairHost } from "./account-support";
import { waitFor } from "./axod-support";
import { objectRows } from "./storage";

const digest = (...chunks: Uint8Array[]) => chunks.reduce((sha, bytes) => sha.update(bytes), createHash("sha256")).digest("hex");
async function readPlan(response: Response) {
  const plan = await response.json();
  assert.ok(plan && typeof plan === "object" && "uploadId" in plan && typeof plan.uploadId === "string");
  return {uploadId: plan.uploadId, fields: plan};
}
const partBytes = 32 * 1024 ** 2;

test("one PUT still stores exactly 100 MiB, and refuses one byte more", async t => {
  const h = await harness(); t.after(() => h.close());
  const person = await signIn(h);
  const mib = new Uint8Array(1024 ** 2);
  const sha = createHash("sha256");
  for (let i = 0; i < 100; i++) sha.update(mib);
  const url = new URL(`api/v1/account/assets/${sha.digest("hex")}`, h.url);
  async function put(size: number) {
    let remaining = size;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        if (!remaining) return stream.close();
        const chunk = mib.subarray(0, remaining);
        stream.enqueue(chunk); remaining -= chunk.byteLength;
      },
    });
    const init = {method: "PUT", headers: {...person.headers, "Content-Length": String(size), "X-Axo-Asset-Name": "large"},
      body, duplex: "half"};
    return fetch(url, init);
  }
  const limit = 100 * mib.length;
  const accepted = await put(limit);
  assert.equal(accepted.status, 201, await accepted.clone().text());
  assert.equal(assetSchema.parse(await accepted.json()).size, limit);
  const refused = await put(limit + 1);
  assert.equal(refused.status, 413);
});

test("resending and resuming parts across person and host routes commits one verified asset", async t => {
  const h = await harness(); t.after(() => h.close());
  const person = await signIn(h), host = await pairHost(h, person);
  const first = new Uint8Array(partBytes).fill(3), last = new Uint8Array([4, 5]);
  const hash = digest(first, last), size = first.length + last.length;
  const base = `api/v1/account/assets/${hash}`;
  const hostBase = `api/v1/accounts/${person.accountId}/hosts/${host.hostId}/assets/${hash}`;
  const creds = {Authorization: `Bearer ${host.credential}`, "X-Axo-Credential-Id": host.credentialId};
  const start = () => fetch(new URL(base + "/uploads", h.url), {method: "POST", headers: {...person.headers,
    "Content-Type": "video/mp4", "X-Axo-Asset-Name": "movie.mp4"}, body: JSON.stringify({size})});
  const created = await start();
  assert.equal(created.status, 201, await created.clone().text());
  const {uploadId, fields: plan} = await readPlan(created);
  assert.deepEqual(plan, {uploadId, partBytes, parts: 2});
  const url = () => new URL(hostBase + "/uploads/" + uploadId, h.url);
  const part = (n: number, bytes: Uint8Array<ArrayBuffer>) => fetch(url() + `/parts/${n}`, {method: "PUT", headers: creds, body: bytes});
  const complete = () => fetch(url() + "/complete", {method: "POST", headers: creds});
  assert.equal((await start()).status, 409);
  assert.equal((await fetch(url(), {headers: person.headers})).status, 403);
  assert.equal((await part(1, last)).status, 400);
  assert.equal((await part(3, last)).status, 400);
  assert.equal((await part(2, new Uint8Array([1, 2]))).status, 200);
  assert.equal((await complete()).status, 409);
  await h.restart();
  assert.deepEqual(await (await fetch(url(), {headers: creds})).json(), {...plan, size, received: [2]});
  assert.equal((await part(2, last)).status, 200);
  const uploaded = await part(1, first);
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await uploaded.json(), {part: 1});
  assert.deepEqual(await (await fetch(url(), {headers: creds})).json(), {...plan, size, received: [1, 2]});
  assert.equal((await fetch(new URL(base, h.url), {method: "HEAD", headers: person.headers})).status, 404);
  const done = await complete();
  assert.equal(done.status, 201, await done.clone().text());
  const asset = assetSchema.parse(await done.json());
  assert.equal(asset.mimeType, "application/octet-stream");
  assert.equal(asset.size, size);
  assert.equal(asset.asset, `sha256:${hash}`);
  const retry = await complete();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), asset);
  assert.equal((await start()).status, 200, "ready assets deduplicate without another upload");
  assert.equal((await complete()).status, 200, "the completion receipt survives a deduplicated PUT");
});

test("refused sizes, digest mismatch, abort and expiry leave no upload or ready bytes", async t => {
  const h = await harness(); t.after(() => h.close());
  const person = await signIn(h), host = await pairHost(h, person);
  const creds = {Authorization: `Bearer ${host.credential}`, "X-Axo-Credential-Id": host.credentialId};
  const hash = digest(new Uint8Array([2]));
  const base = `api/v1/accounts/${person.accountId}/hosts/${host.hostId}/assets/${hash}/uploads`;
  const start = (size: number) => fetch(new URL(base, h.url), {method: "POST", headers: {...creds, "X-Axo-Asset-Name": "large.bin"}, body: JSON.stringify({size})});
  assert.equal((await start(0)).status, 400);
  assert.equal((await start(ASSET_LIMITS.assetBytes + 1)).status, 413);
  for (const outcome of ["mismatch", "abort", "expiry"]) {
    const setup = await start(outcome === "mismatch" ? 1 : ASSET_LIMITS.assetBytes);
    assert.equal(setup.status, 201);
    const {uploadId} = await readPlan(setup);
    const url = () => new URL(base + "/" + uploadId, h.url);
    const [handle] = objectRows<{r2: string}>(h, "AxoAssetsDO", "SELECT r2 FROM uploads");
    assert.ok(handle);
    if (outcome === "mismatch") {
      assert.equal((await fetch(url() + "/parts/1", {method: "PUT", headers: creds, body: new Uint8Array([1])})).status, 200);
      const refused = await fetch(url() + "/complete", {method: "POST", headers: creds});
      assert.equal(refused.status, 400);
      const error = await refused.json();
      assert.ok(error && typeof error === "object" && "code" in error && error.code === "mismatch");
    } else if (outcome === "abort") {
      assert.equal((await fetch(url(), {method: "DELETE", headers: creds})).status, 204);
    } else {
      await h.restart(() => { objectRows(h, "AxoAssetsDO", "UPDATE assets SET reserved_until = 1", true); });
      // Another reservation wakes the real DO alarm for the now-overdue row. No request to
      // the expired upload is needed for cleanup, even across DO eviction.
      const otherBase = base.replace(hash, digest(new Uint8Array([7])));
      assert.equal((await fetch(new URL(otherBase, h.url), {method: "POST", headers: {...creds, "X-Axo-Asset-Name": "other"}, body: '{"size":1}'})).status, 201);
      await waitFor("expired multipart cleanup", 5_000, async () =>
        objectRows(h, "AxoAssetsDO", `SELECT 1 FROM uploads WHERE hash = '${hash}'`).length ? undefined : true);
    }
    const key = `accounts/${person.accountId}/${hash}`;
    const { AXO_ASSETS: bucket } = await h.mf.getBindings<Pick<Env, "AXO_ASSETS">>();
    assert.equal(await bucket.head(key), null);
    await assert.rejects(bucket.resumeMultipartUpload(key, handle.r2).uploadPart(1, new Uint8Array([1])));
    const missing = await fetch(url(), {headers: creds});
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), {code: "notFound"});
  }
});
