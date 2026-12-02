import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

// Reachability fixtures for the Feynman scenarios, not traces of production code.
// Each step must be enabled in the same model used for exhaustive checking.
const upload = "specs/sessions/upload-wakes.spock";
const uploadModel = { model: "upload_wakes" };

test("Pi reports before writing to an existing transcript", async () => {
  const trace = createTrace({ lines: 0 }).step("turn")
    .step("end_message").step("append_line").step("vnode").step("turn")
    .step("commit", { cloud: 1 }).step("committed").step("turn", { watch_file: true })
    .step("end_message").step("report_event").step("pi_event").step("turn", { woken: false })
    .step("append_line").step("vnode").step("turn").step("commit", { cloud: 2 });
  await expect(trace).toConformTo(upload, uploadModel);
});

test("Pi writes before it reports", async () => {
  const trace = createTrace({ lines: 0 }).step("turn")
    .step("end_message").step("append_line").step("report_event")
    .step("vnode").step("pi_event").step("turn").step("commit", { cloud: 1 })
    .step("committed").step("turn", { woken: false });
  await expect(trace).toConformTo(upload, uploadModel);
});

test("creating the transcript wakes the directory watch after Pi's event is gone", async () => {
  const trace = createTrace({ lines: 0 }).step("turn", { watch_directory: true })
    .step("end_message").step("report_event").step("pi_event").step("turn", { woken: false })
    .step("append_line").step("vnode").step("turn").step("commit", { cloud: 1 });
  await expect(trace).toConformTo(upload, uploadModel);
});

test("an idle uploader cannot take a timer-driven turn", async () => {
  const trace = createTrace({ woken: true }).step("turn", { woken: false }).step("turn");
  const report = await checkTrace(trace, upload, uploadModel);
  expect(report.outcome).toMatchObject({ kind: "diverges", line: 3 });
});

const archive = "specs/sessions/archived-in-the-cloud.spock";
const archiveModel = { model: "archived_in_the_cloud" };

function withUploadedTranscript(twoLines = false) {
  const trace = createTrace({ file: [1] }).step("handshake")
    .step("deliver", [{ Sync: 1 }]).step("deliver", [{ SyncReply: [1, 0] }])
    .step("upload").step("deliver", [{ Append: [1, 0, 1] }]).step("deliver", [{ Appended: [1, 1] }]);
  return twoLines ? trace.step("pi_writes").step("upload")
    .step("deliver", [{ Append: [1, 1, 2] }]).step("deliver", [{ Appended: [1, 2] }]) : trace;
}

test("archive and reopen a fully uploaded transcript", async () => {
  const trace = withUploadedTranscript(true).step("archive").step("evict").step("evicted", { file: null })
    .step("reopen").step("deliver", [{ Fetch: 1 }]).step("deliver", [{ Fetched: [1, [1, 2]] }])
    .step("reopened", { pi: true, file: [1, 2], in_cloud: false });
  await expect(trace).toConformTo(archive, archiveModel);
});

test("crash after recording the eviction preserves a transcript to reopen", async () => {
  const trace = withUploadedTranscript().step("archive").step("evict", { in_cloud: true, file: [1] })
    .step("crash").step("reopen", { reopening: "Ready" })
    .step("reopened", { pi: true, file: [1], in_cloud: false });
  await expect(trace).toConformTo(archive, archiveModel);
});

test("a lost fetch reply leaves the transcript archived in the cloud", async () => {
  const trace = withUploadedTranscript().step("archive").step("evict").step("evicted")
    .step("reopen").step("deliver", [{ Fetch: 1 }]).step("lose_reply", [{ Fetched: [1, [1]] }])
    .step("fetch_timeout", { archived: true, in_cloud: true, pi: false, reopening: "NotReopening" });
  await expect(trace).toConformTo(archive, archiveModel);
});

const atxf = "specs/sessions/atxf-records.spock";
const atxfModel = { model: "atxf_records" };
const first = { Normal: 1 };
const second = { Normal: 2 };

test("a live batch translates inline", async () => {
  const trace = createTrace({ lines: [] }).step("write").step("write").step("upload")
    .step("append", { atxf: [[first], [first, second]], alarm: false }).step("appended");
  await expect(trace).toConformTo(atxf, atxfModel);
});

test("eviction between batches requires read-back", async () => {
  const trace = createTrace({ lines: [] }).step("write").step("upload").step("append").step("appended")
    .step("evict", { stream: null }).step("write").step("upload").step("append", { atxf: [[first]], alarm: true })
    .step("appended").step("alarm", { atxf: [[first], [first, second]], alarm: false });
  await expect(trace).toConformTo(atxf, atxfModel);
});

test("a cut translates the replacement against the kept prefix", async () => {
  const trace = createTrace({ lines: [] }).step("write").step("write").step("upload").step("append")
    .step("appended").step("rewrite").step("truncate", { atxf: [[first]], stream: null })
    .step("truncated", { host_epoch: 2 }).step("upload").step("append").step("appended")
    .step("alarm", { atxf: [[first], [first, { Rewritten: 3 }]] });
  await expect(trace).toConformTo(atxf, atxfModel);
});

test("a pre-ATXF transcript translates one record per alarm after its first read", async () => {
  const third = { Normal: 3 };
  const trace = createTrace({ lines: [first, second, third], untouched: true, alarm: false })
    .step("read").step("alarm", { atxf: [[first]] }).step("alarm", { atxf: [[first], [first, second]] })
    .step("alarm", { atxf: [[first], [first, second], [first, second, third]], alarm: false });
  await expect(trace).toConformTo(atxf, { model: "stored_before_atxf" });
});

test("a refused line stops translation, not storage", async () => {
  const trace = createTrace({ lines: [] }).step("write").step("write_refused").step("write")
    .step("upload").step("append", { error: true }).step("appended").step("upload")
    .step("append", { lines: [first, { Refused: 2 }, { Normal: 3 }], atxf: [[first]] }).step("appended");
  await expect(trace).toConformTo(atxf, atxfModel);
});
