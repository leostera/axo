import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const spec = "specs/sessions/session-sync.spock";
const first = { Original: 1 };
const second = { Original: 2 };
const third = { Original: 3 };
const rewritten = "RewrittenFirst";
type Replay = ReturnType<typeof createTrace>;
type Leg = "MacToHost" | "HostToSession" | "SessionToHost" | "HostToMac";
type Frame = object | string;

function frame(leg: Leg, socket: number, frame: Frame) { return { leg, socket, frame }; }
function deliver(trace: Replay, leg: Leg, socket: number, value: Frame) {
  return trace.step("deliver", [frame(leg, socket, value)]);
}
function request(trace: Replay, socket: number, value: Frame) {
  deliver(trace, "MacToHost", socket, value);
  return deliver(trace, "HostToSession", socket, value);
}
function reply(trace: Replay, socket: number, value: Frame) {
  deliver(trace, "SessionToHost", socket, value);
  return deliver(trace, "HostToMac", socket, value);
}
function manifest(trace: Replay, socket: number, round: number, present = true, version = 1) {
  deliver(trace, "MacToHost", socket, { Sync: [round, present, version] });
  return deliver(trace, "HostToSession", socket, { Head: round });
}
function handshake(trace: Replay, socket: number, round: number, records: unknown[], present = true, version = 1) {
  manifest(trace, socket, round, present, version);
  return reply(trace, socket, { HeadIs: [round, records.length > 0, 1, records] });
}
function append(trace: Replay, socket: number, epoch: number, from: number, native: unknown) {
  return request(trace, socket, { Append: [epoch, from, native] });
}
function cutRequest(trace: Replay, round: number) {
  request(trace, 1, { ReadChains: round });
  reply(trace, 1, { Chains: [round, [first]] });
  return deliver(trace, "MacToHost", 1, { Cut: [round, []] });
}

test("pairing a Mac with history uploads both lines with two outstanding appends", async () => {
  const trace = createTrace({ "mac.lines": [first, second] }).step("reconnect");
  handshake(trace, 1, 1, []).saw({ "mac.in_flight": 2 });
  append(trace, 1, 1, 0, first);
  append(trace, 1, 1, 1, second);
  reply(trace, 1, { Committed: [first] });
  reply(trace, 1, { Committed: [first, second] }).saw({ "mac.cursor": [first, second], "mac.in_flight": 0 });
  await expect(trace).toConformTo(spec, { model: "legacy_unordered_backfill" });
});

test("a new line waits behind the two in-flight backfill appends", async () => {
  const trace = createTrace({ "mac.lines": [first, second] }).step("reconnect");
  handshake(trace, 1, 1, []);
  append(trace, 1, 1, 0, first).step("pi_writes", { "mac.in_flight": 2 });
  reply(trace, 1, { Committed: [first] });
  append(trace, 1, 1, 1, second);
  append(trace, 1, 1, 2, third);
  reply(trace, 1, { Committed: [first, second] });
  reply(trace, 1, { Committed: [first, second, third] }).saw({ "mac.cursor": [first, second, third] });
  await expect(trace).toConformTo(spec, { model: "legacy_unordered_backfill" });
});

test("when the socket drops after commit, the next handshake avoids reupload", async () => {
  const trace = createTrace({ "mac.lines": [first, second] }).step("reconnect");
  handshake(trace, 1, 1, []);
  append(trace, 1, 1, 0, first);
  append(trace, 1, 1, 1, second).step("drop_socket").step("reconnect");
  handshake(trace, 2, 2, [first, second]).saw({ "mac.cursor": [first, second], "mac.in_flight": 0 });
  deliver(trace, "SessionToHost", 1, { Committed: [first] });
  deliver(trace, "SessionToHost", 1, { Committed: [first, second] }).saw({ network: [] });
  await expect(trace).toConformTo(spec, { model: "legacy_unordered_backfill" });
});

test("the cloud head restores the cursor after axo.db is reset", async () => {
  const trace = createTrace({ "mac.cursor": [first, second] }).step("reset_db", { "mac.cursor": null }).step("reconnect");
  handshake(trace, 1, 1, [first, second]).saw({ "mac.cursor": [first, second], network: [] });
  await expect(trace).toConformTo(spec, { model: "legacy_unordered_existing_copy" });
});

test("a rewritten first line cuts the existing cloud transcript before reupload", async () => {
  const trace = createTrace({ "mac.cursor": [first, second] }).step("reconnect");
  handshake(trace, 1, 1, [first, second]).step("rewrite_file");
  handshake(trace, 1, 2, [first, second]);
  request(trace, 1, { ReadChains: 2 });
  reply(trace, 1, { Chains: [2, [first, second]] }).saw({ "mac.cursor": [] });
  request(trace, 1, { Cut: [2, []] });
  reply(trace, 1, { CutDone: [2, 2] });
  append(trace, 1, 2, 0, rewritten);
  append(trace, 1, 2, 1, second);
  reply(trace, 1, { Committed: [rewritten] });
  reply(trace, 1, { Committed: [rewritten, second] }).saw({ "cloud.records": [rewritten, second], "cloud.epoch": 2 });
  await expect(trace).toConformTo(spec, { model: "legacy_unordered_existing_copy" });
});

test("after deletion and a socket drop, the next manifest archives without erasing", async () => {
  const trace = createTrace({ "mac.cursor": [first] }).step("reconnect");
  handshake(trace, 1, 1, [first]).step("delete_session").step("drop_socket").step("reconnect");
  handshake(trace, 2, 2, [first], false, 2);
  deliver(trace, "MacToHost", 1, { Meta: [false, 2] }).saw({ "host.archived": true, "host.known": true, "cloud.records": [first], network: [] });
  await expect(trace).toConformTo(spec, { model: "archive_one_line" });
});

test("legacy: a stale acknowledgement cancels recovery for an unrelated lost append", async () => {
  const trace = createTrace({ "mac.lines": [] }).step("pi_writes").step("reconnect");
  handshake(trace, 1, 1, []).step("rewrite_file");
  manifest(trace, 1, 2);
  append(trace, 1, 1, 0, first);
  reply(trace, 1, { HeadIs: [2, false, 1, []] });
  deliver(trace, "SessionToHost", 1, { Committed: [first] });
  trace.step("deliver", [frame("HostToMac", 1, { Committed: [first] })], { "mac.in_flight": 0 });
  trace.step("lose", [frame("MacToHost", 1, { Append: [1, 0, rewritten] })]);
  const report = await checkTrace(trace, spec, { model: "legacy_unordered_stale_ack" });
  expect(report.outcome).toMatchObject({ kind: "invariant", name: "State::synced_once_quiet", line: trace.length });
});

test("legacy: a delayed cut can erase the line whose acknowledgement is in flight", async () => {
  const trace = createTrace({ "mac.cursor": [first] }).step("reconnect").step("rewrite_file");
  deliver(trace, "MacToHost", 1, { Sync: [1, true, 1] });
  handshake(trace, 1, 2, [first]);
  cutRequest(trace, 2);
  trace.step("lose", [frame("HostToSession", 1, { Head: 1 })]);
  deliver(trace, "SessionToHost", 1, "RpcFailed");
  deliver(trace, "HostToMac", 1, "Resync");
  handshake(trace, 1, 3, [first]);
  cutRequest(trace, 3);
  deliver(trace, "HostToSession", 1, { Cut: [3, []] });
  reply(trace, 1, { CutDone: [3, 2] });
  append(trace, 1, 2, 0, rewritten);
  deliver(trace, "HostToSession", 1, { Cut: [2, []] });
  reply(trace, 1, { Committed: [rewritten] });
  const report = await checkTrace(trace, spec, { model: "legacy_unordered_delayed_cut" });
  expect(report.outcome).toMatchObject({ kind: "invariant", name: "State::acked_means_committed", line: trace.length });
});
