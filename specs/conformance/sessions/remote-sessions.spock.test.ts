import { expect, test } from "vitest";
import { checkTrace, createTrace, type TraceBuilder } from "vitest-spock";

const spec = "specs/sessions/remote-sessions.spock";
const model = "remote_sessions";
const user = (turn: number, id: number) => ({ User: [turn, id] });
const prompt = { Prompt: 1 };

function empty() {
  return createTrace({ pane: { epoch: 1, entries: [] } });
}

function toHost(trace: TraceBuilder) {
  return trace.step("peer_command").step("client_command").step("host_command");
}

function toPi(trace: TraceBuilder) {
  return toHost(trace).step("studio_axod_command").step("bridge");
}

function answer(trace: TraceBuilder) {
  return trace.step("host_reply").step("client_reply").step("peer_reply").step("answered");
}

type Entry = ReturnType<typeof user> | { Reply: number } | { Stopped: number };

function show(trace: TraceBuilder, entries: Entry[], state = {}, epoch = 1) {
  return trace.step("written").step("upload").step("records")
    .step("shown", { ...state, pane: { epoch, entries } });
}

function noStudioReply() {
  return toPi(empty().step("prompt")).step("lose_packet", { landed: [[1, 1]], faults: 0 });
}

test("a MacBook prompt and reply are shown from the Studio's copied log", async () => {
  const trace = answer(toPi(empty().step("prompt"))).step("finish");
  show(trace, [user(1, 1), { Reply: 1 }], { pending: [], delivered: [1] });
  await expect(trace).toConformTo(spec, { model });
});

test("a sleeping Studio refuses a new prompt and the editor gets its text back", async () => {
  const trace = toHost(empty().step("sleep").step("offline").step("prompt"))
    .step("client_reply").step("peer_reply").step("answered", { returned: [1], landed: [], pending: [] })
    .step("wake").step("online");
  await expect(trace).toConformTo(spec, { model });
});

test("a lost reply retries with the same command ID without running twice", async () => {
  const trace = noStudioReply().step("deadline").step("client_reply").step("peer_reply")
    .step("answered", { "pending[1]": "Uncertain" }).step("retry");
  answer(toPi(trace)).step("finish", { landed: [[1, 1]] });
  show(trace, [user(1, 1), { Reply: 1 }]);
  await expect(trace).toConformTo(spec, { model });
});

test("a remote prompt held during a local turn runs after the stop", async () => {
  const trace = show(empty().step("local_prompt"), [user(1, 0)]);
  answer(toPi(trace.step("prompt"))).step("stop", { held: [1], steering: [] });
  answer(toPi(trace)).step("finish", { stops: [[1, 1]], editor: [], landed: [[1, 1]] });
  show(trace, [user(1, 0), { Stopped: 1 }, user(2, 1), { Reply: 2 }]);
  await expect(trace).toConformTo(spec, { model });
});

test("a busy Studio displays the in-progress local turn", async () => {
  const trace = show(empty().step("local_prompt", { running: 1 }), [user(1, 0)]);
  await expect(trace).toConformTo(spec, { model });
});

test("Leo's running prompt is reconciled before it finishes", async () => {
  const trace = show(toPi(empty().step("prompt")), [user(1, 1)], { pending: [], delivered: [1], running: 1 });
  await expect(trace).toConformTo(spec, { model });
});

test("a lost reply can leave Leo's prompt landed but still pending", async () => {
  await expect(noStudioReply()).toConformTo(spec, { model });
});

test("a delayed stop cannot end the next turn", async () => {
  const trace = show(answer(toPi(empty().step("prompt"))), [user(1, 1)]).step("stop")
    .step("finish").step("local_prompt", { running: 2 });
  toPi(trace).step("host_reply", { commands: [[{ Stop: 1 }, { HostReply: [1, "Ignored"] }]], stops: [] });
  await expect(trace).toConformTo(spec, { model });
});

test("a shorter epoch replaces the displayed transcript", async () => {
  const trace = show(answer(toPi(empty().step("prompt"))).step("finish"), [user(1, 1), { Reply: 1 }]);
  show(trace.step("rewrite"), [user(1, 1)], {}, 2);
  await expect(trace).toConformTo(spec, { model: "resnapshot_after_cut" });
});

test("two equal-text prompts reconcile by ID even when the second lands first", async () => {
  const trace = empty().step("prompt").step("prompt");
  const second = { Prompt: 2 };
  trace.step("peer_command", { commands: [[prompt, "Peer"], [second, { Client: 1 }]] })
    .step("client_command").step("host_command").step("studio_axod_command").step("bridge");
  show(trace, [user(1, 2)]).step("host_reply", { delivered: [2], pending: [[1, "Sending"]] });
  await expect(trace).toConformTo(spec, { model: "same_text_prompts" });
});

test("the model rejects a trace returning an uncertain prompt after renewal", async () => {
  const trace = toHost(empty().step("prompt")).step("studio_axod_command").step("renew")
    .step("answered", { "pending[1]": "Uncertain" }).step("retry").step("peer_command")
    .step("answered", { returned: [1] });
  const report = await checkTrace(trace, spec, { model: "peer_renewal" });
  expect(report.outcome.kind).toBe("diverges");
});
