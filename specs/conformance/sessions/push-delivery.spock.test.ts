import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const spec = "specs/sessions/push-delivery.spock";

function connected() {
  return createTrace({}).step("connect").step("hello").step("receive", { "tab.phase": "Welcomed" });
}

function openedFromStore() {
  return connected().step("open").step("store_read").step("receive_read")
    .step("receive", { "tab.phase": "Open", open_reads: 1 });
}

function append(trace: ReturnType<typeof createTrace>) {
  return trace.step("commit").step("store_write").step("receive_change");
}

test("opening the web app reads its window; the next record comes from the append", async () => {
  const trace = append(openedFromStore())
    .step("pump", { gap_reads: 0 }).step("receive", { "tab.at": 3, "tab.records": [[1, 1], [2, 1], [3, 1]] })
    .step("ack", { "host.rows[1].acked": 3 });
  await expect(trace).toConformTo(spec, { model: "two_records" });
});

test("a streamed reply disappears when the recorded reply arrives", async () => {
  const preview = openedFromStore().step("stream").step("stream")
    .step("receive").step("receive", { "tab.progress": { Some: { epoch: 1, cursor: 2, revision: 2 } } });
  const trace = append(preview).step("pump").step("receive")
    .step("receive", { "tab.at": 2, "tab.records[2]": 1 }).step("ack");
  await expect(trace).toConformTo(spec, { model: "one_record" });
});

test("hibernation keeps the outstanding cursor, then one read fills the lost cache entry", async () => {
  const first = append(openedFromStore().step("stall")).step("pump", { "host.rows[1].sent": 2 });
  const trace = append(first).step("hibernate", { "host.recent": [], "host.rows[1].acked": 1 })
    .step("resume").step("receive").step("ack", { "host.rows[1].acked": 2 })
    .step("pump", { gap_reads: 1 }).step("store_read").step("receive_read").step("receive", { "tab.at": 3 })
    .step("ack", { "host.rows[1].acked": 3, gap_reads: 1 });
  await expect(trace).toConformTo(spec, { model: "one_record" });
});

test("reopening a cached head uses no store read", async () => {
  const trace = connected().step("open", { open_reads: 0 }).step("receive", { "tab.at": 2 })
    .step("close").step("reconnect").step("hello").step("receive")
    .step("open", { open_reads: 0 }).step("receive", { "tab.at": 2, "host.rows[2].acked": 2 });
  await expect(trace).toConformTo(spec, { model: "cached_head" });
});

test("a forced reset leaves a durable row; reconnect sweeps it and restores delivery", async () => {
  const reopened = openedFromStore().step("forced_reset", { "host.rows[1].acked": 1, "tab.phase": "Offline" })
    .step("verify").step("store_head").step("receive_change")
    .step("reconnect").step("hello", { "host.rows": [] }).step("receive").step("open").step("receive");
  const trace = append(reopened).step("pump").step("receive", { "tab.at": 2 })
    .step("ack", { "host.rows": [[2, { epoch: 1, sent: 2, acked: 2, outstanding: 0 }]] });
  await expect(trace).toConformTo(spec, { model: "one_record" });
});

test("a cut preserves its prefix and the replacement record has the new epoch", async () => {
  const cut = openedFromStore().step("truncate").step("store_write").step("receive_change")
    .step("receive", { "tab.epoch": 2, "tab.records": [[1, 1]] });
  const trace = append(cut).step("pump").step("receive", { "tab.records": [[1, 1], [2, 2]] });
  await expect(trace).toConformTo(spec, { model: "two_records" });
});

test("a second incremental batch cannot pass an outstanding cursor", async () => {
  const first = append(openedFromStore()).step("pump");
  const trace = append(first).step("pump");
  const report = await checkTrace(trace, spec, { model: "one_record" });
  expect(report.outcome.kind).toBe("diverges");
});
