import { expect, test } from "vitest";
import { createTrace, type Trace } from "vitest-spock";

const spec = "specs/assets/assets.spock";
type Hash = "H1" | "H2";

function upload(trace: Trace, hash: Hash, account = "A") {
  return trace.step("upload", [account, hash]).step("reserve", [account, hash])
    .step("store", [account, hash]).step("commit", [account, hash]).step("put_done", [account, hash]);
}

function fetch(trace: Trace, slot: number, hash: Hash) {
  return trace.step("get", [slot, hash]).step("lookup", [slot]).step("read_index", [slot]);
}

function remove(trace: Trace, hash: Hash) {
  return trace.step("request_delete", ["A", hash]).step("delete", ["A"]);
}

test("both uploaded attachments reach Pi", async () => {
  const trace = upload(upload(createTrace({}), "H1"), "H2").step("send_prompt");
  for (const slot of [4, 5]) {
    trace.step("lookup", [slot]).step("read_index", [slot]).step("fill", [slot]).step("got", [slot]);
  }
  trace.saw({ prompt: { Delivered: 2 } });
  await expect(trace).toConformTo(spec, { model: "prompt_attachments" });
});

test("the second read hits the cache without consulting the index", async () => {
  const trace = fetch(upload(createTrace({}), "H1"), 0, "H1")
    .step("fill", [0]).step("got", [0])
    .step("get", [1, "H1"]).step("lookup", [1]).step("got", [1], { leo_missed_upload: false });
  await expect(trace).toConformTo(spec, { model: "cache_and_delete" });
});

test("a cache entry and a forged PUT do not reveal another account's attachment", async () => {
  const trace = fetch(upload(createTrace({}), "H1"), 0, "H1").step("fill", [0]).step("got", [0]);
  fetch(trace, 2, "H1").step("fill", [2]).step("got", [2]);
  upload(trace, "H1", "B");
  fetch(trace, 3, "H1").step("fill", [3]).step("got", [3], {
    mallory_received_h1: false,
    objects: [[["A", "H1"], { Content: "H1" }]],
  });
  await expect(trace).toConformTo(spec, { model: "account_cache_isolation" });
});

function deleteWithFillPending() {
  const trace = fetch(upload(createTrace({}), "H1"), 0, "H1");
  return remove(trace, "H1").step("purge_first", ["A", "H1"]);
}

test("the late purge removes bytes filled after the first purge", async () => {
  const trace = deleteWithFillPending().step("fill", [0]).step("got", [0])
    .step("unstore", ["A", "H1"]).step("unstore_done", ["A", "H1"])
    .step("purge_late", ["A", "H1"], { cache: [], settled: [["A", "H1"]] });
  await expect(trace).toConformTo(spec, { model: "cache_and_delete" });
});

test("an early 404 is not cached over a later successful PUT", async () => {
  const trace = fetch(createTrace({}), 0, "H1").step("fill", [0], { cache: [] }).step("got", [0]);
  fetch(upload(trace, "H1"), 1, "H1").step("fill", [1]).step("got", [1], { leo_missed_upload: false });
  await expect(trace).toConformTo(spec, { model: "cache_and_delete" });
});

test("a slow read can still hold bytes after the first purge", async () => {
  const trace = deleteWithFillPending().saw({ cache: [], reads: [[0, {
    account: "A", hash: "H1", after_upload: true, deletes: 0, stage: { Fill: { Some: { Content: "H1" } } },
  }]] });
  await expect(trace).toConformTo(spec, { model: "cache_and_delete" });
});

test("deleting an attachment during the Mac fetch refuses the entire prompt", async () => {
  const trace = upload(upload(createTrace({}), "H1"), "H2").step("send_prompt");
  remove(trace, "H2");
  for (const slot of [4, 5]) {
    trace.step("lookup", [slot]).step("read_index", [slot]).step("fill", [slot]).step("got", [slot]);
  }
  trace.saw({ prompt: "Refused", attachments_validated: 1 });
  await expect(trace).toConformTo(spec, { model: "prompt_attachments" });
});
