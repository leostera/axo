import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/sessions/storage-in-r2.spock";
const model = { model: "storage_in_r2" };
const first = { Normal: 1 };
const second = { Normal: 2 };
type Replay = ReturnType<typeof createTrace>;

function header(trace: Replay, epoch = 1, keep = 0, parent = 0) {
  return trace.step("alarm").step("deliver_r2", [{ Put: [1, [0, { Header: epoch }], { Ancestry: [keep, parent] }] }])
    .step("deliver_r2", [{ Stored: [1, true] }]);
}

function segment(trace: Replay, epoch: number, from: number, lines: object[]) {
  const key = [0, { Records: [epoch, from, from + lines.length - 1] }];
  const body = { Native: lines };
  return trace.step("alarm").step("deliver_r2", [{ Put: [1, key, body] }])
    .step("deliver_r2", [{ Stored: [1, true] }]).step("alarm").step("deliver_r2", [{ Get: [1, key] }])
    .step("deliver_r2", [{ Got: [1, body] }]);
}

function uploadTwo() {
  return createTrace({ "session.truth": [] }).step("write").step("write").step("upload").step("append").step("uploaded");
}

test("a live segment drops its lines only after the GET reply", async () => {
  const trace = uploadTwo().step("alarm", { "session.translated": 2 });
  segment(header(trace), 1, 1, [first, second]).saw({ "session.lines": [], "session.saved": [0, 2] });
  await expect(trace).toConformTo(spec, model);
});

test("a cut before R2 storage still restores both epochs", async () => {
  const trace = uploadTwo().step("rewrite").step("truncate", { "session.cut": [[[1, 1], first], [[1, 2], second]] })
    .step("uploaded").step("upload").step("append").step("uploaded").step("alarm");
  segment(header(trace), 1, 1, [first, second]);
  segment(header(trace, 2, 1, 1), 2, 2, [{ Rewritten: 3 }]);
  trace.saw({ "session.lines": [], "session.cut": [], "session.epoch": 2 });
  await expect(trace).toConformTo(spec, model);
});

test("a lost PUT reply retries the same key and bytes", async () => {
  const trace = createTrace({ "session.truth": [] }).step("write").step("upload").step("append").step("uploaded")
    .step("alarm", { "session.translated": 1 });
  const put = { Put: [1, [0, { Header: 1 }], { Ancestry: [0, 0] }] };
  trace.step("alarm").step("deliver_r2", [put]).step("lose_r2", [{ Stored: [1, true] }])
    .step("deliver_r2", [{ Failed: 1 }]).step("alarm").step("deliver_r2", [put]).step("deliver_r2", [{ Stored: [1, true] }]);
  segment(trace, 1, 1, [first]).saw({ "session.lines": [] });
  await expect(trace).toConformTo(spec, model);
});

test("after eviction the next translation resumes at the saved checkpoint", async () => {
  const trace = uploadTwo().step("alarm");
  segment(header(trace), 1, 1, [first, second]).step("evict", { "session.stream": null })
    .step("write").step("upload").step("append").step("uploaded").step("alarm", { "session.translated": 3 });
  segment(trace, 1, 3, [{ Normal: 3 }]).saw({ "session.lines": [] });
  await expect(trace).toConformTo(spec, model);
});

test("the backfill alarm stores preexisting translations oldest first", async () => {
  const third = { Normal: 3 };
  const trace = createTrace({ "session.truth": [first, second, third], "session.translated": 3 });
  segment(header(trace), 1, 1, [first, second]);
  segment(trace, 1, 3, [third]).saw({ "session.lines": [], "session.alarm": false });
  await expect(trace).toConformTo(spec, { model: "preexisting_transcript" });
});
