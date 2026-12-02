import { expect, test } from "vitest";
import { checkTrace, createTrace, type Trace } from "vitest-spock";

const spec = "specs/sessions/client-delivery.spock";
const first = { cursor: 1, written_epoch: 1 };
const second = { cursor: 2, written_epoch: 1 };
const third = { cursor: 3, written_epoch: 1 };
const replacement = { cursor: 2, written_epoch: 2 };

function subscribe(trace: Trace) {
  return trace.step("hello").step("welcome").step("subscribe").step("subscribe");
}

function open(trace: Trace) {
  return trace.step("open").step("watch").step("watch")
    .step("query_records").step("read_reply").step("deliver_frame");
}

function opened() {
  return open(subscribe(createTrace({}).step("connect")));
}

function notice(trace: Trace) {
  return trace.step("send_notice").step("receive_notice").step("finish_notice");
}

function mutation(trace: Trace, kind: "append" | "truncate") {
  return notice(trace.step(kind).step("advance_mutation").step("advance_mutation"));
}

function batch(trace: Trace) {
  return trace.step("live_read").step("query_records").step("read_reply").step("deliver_frame");
}

function ack(trace: Trace, epoch: number, cursor: number) {
  return trace.step("send_ack", { ack: { Some: cursor } })
    .step("receive_ack", { view: { Some: { epoch, sent: cursor, acked: cursor, outstanding: 0, opening: false } } });
}

function tab(records: unknown[], options: Record<string, unknown> = {}) {
  return { tab: {
    epoch: 1, records, acked: records.length, needs_ack: false, older: 0, opened: true,
    progress: "None", stalled: false, dropped: false, prompt: "NoPrompt", ...options,
  } };
}

test("opening the web app gets the window, then a live record", async () => {
  const trace = opened().saw(tab([first, second]));
  ack(batch(mutation(trace, "append")), 1, 3).saw(tab([first, second, third]));
  await expect(trace).toConformTo(spec, { model: "legacy_cutback" });
});

test("progress snapshots reach the tab and the finished record clears them", async () => {
  const trace = opened();
  notice(trace.step("stream")).step("deliver_progress", tab([first], { progress: { Some: { cursor: 2, more: false } } }));
  notice(trace.step("stream")).step("deliver_progress", tab([first], { progress: { Some: { cursor: 2, more: true } } }));
  mutation(trace, "append").step("deliver_progress", tab([first]));
  ack(batch(trace), 1, 2).saw(tab([first, second]));
  await expect(trace).toConformTo(spec, { model: "streaming_progress" });
});

test("a backgrounded tab gets one batch until it resumes and acknowledges", async () => {
  const trace = opened().step("stall");
  batch(mutation(trace, "append"));
  mutation(trace, "append").saw(tab([first, second], { stalled: true, acked: 1, needs_ack: true }));
  ack(trace.step("resume"), 1, 2);
  ack(batch(trace), 1, 3).saw(tab([first, second, third]));
  await expect(trace).toConformTo(spec, { model: "live_delivery" });
});

test("a reconnect with cached records reads only beyond the last cursor", async () => {
  const trace = subscribe(createTrace({}).step("connect"));
  trace.step("open", { read: { ReadRequest: { kind: "Opening", epoch: 1, cursor: 2 } } })
    .step("lose_read", [false]).step("read_reply")
    .step("query_records").step("read_reply", { frame: { Some: { Opened: [1, [third]] } } })
    .step("deliver_frame", tab([first, second, third]));
  await expect(trace).toConformTo(spec, { model: "cached_reconnect" });
});

test("legacy cutback works if the tab already has the retained prefix", async () => {
  const trace = opened();
  batch(mutation(trace, "truncate")).saw(tab([first], { epoch: 2 }));
  ack(batch(mutation(trace, "append")), 2, 2).saw(tab([first, replacement], { epoch: 2 }));
  await expect(trace).toConformTo(spec, { model: "legacy_cutback" });
});

test("a prompt while the Mac sleeps is refused with no appended record", async () => {
  const trace = opened().step("prompt").step("advance_command").step("advance_command").step("advance_command")
    .step("advance_command", { ...tab([first], { prompt: "Offline" }), db: [first] });
  await expect(trace).toConformTo(spec, { model: "sleeping_mac" });
});

test("a cold tab pages backwards from the bounded tail window", async () => {
  const trace = opened().saw(tab([second, third], { acked: 3, older: 1 }));
  trace.step("scroll_up").step("query_older").step("older_reply").step("deliver_frame", tab([first, second, third]));
  await expect(trace).toConformTo(spec, { model: "cold_window_and_older" });
});

test("an opening frame lost on the socket triggers reconnection and resumption", async () => {
  const trace = subscribe(createTrace({}).step("connect"));
  trace.step("open").step("query_records").step("read_reply").step("lose_frame", { socket: "Closed" });
  open(subscribe(trace.step("reconnect"))).saw(tab([first, second, third]));
  await expect(trace).toConformTo(spec, { model: "cached_reconnect" });
});

test("the checker rejects a second live read with an outstanding unacknowledged batch", async () => {
  const trace = opened().step("stall");
  batch(mutation(trace, "append"));
  mutation(trace, "append").step("live_read");
  expect((await checkTrace(trace, spec, { model: "live_delivery" })).outcome.kind).toBe("diverges");
});

function cutThroughTailWindow() {
  const trace = createTrace({}).step("append").step("advance_mutation").step("advance_mutation").step("connect");
  open(subscribe(trace)).saw(tab([second, third], { acked: 3, older: 1 }));
  return batch(mutation(trace, "truncate"));
}

test("legacy clamp blocks live catch-up, but an older-page request recovers the prefix", async () => {
  const trace = cutThroughTailWindow().saw({
    ...tab([], { epoch: 2, acked: 1, older: 1 }),
    db: [first],
    view: { Some: { epoch: 2, sent: 1, acked: 1, outstanding: 0, opening: false } },
  });
  await expect(trace).toConformTo(spec, { model: "legacy_cutback" });
  const blocked = await checkTrace([...trace.lines(), { action: "live_read" }], spec, { model: "legacy_cutback" });
  expect(blocked.outcome).toMatchObject({ kind: "diverges", line: trace.lines().length + 1 });
  trace.step("scroll_up").step("query_older").step("older_reply")
    .step("deliver_frame", tab([first], { epoch: 2 }));
  await expect(trace).toConformTo(spec, { model: "legacy_cutback" });
});

test("proposed replay catches up the same tail-only tab without a scroll", async () => {
  const trace = cutThroughTailWindow().saw(tab([], { epoch: 2, older: 1 }));
  ack(batch(trace), 2, 1).saw(tab([first], { epoch: 2 }));
  await expect(trace).toConformTo(spec, { model: "proposed_cutback_replay" });
});
