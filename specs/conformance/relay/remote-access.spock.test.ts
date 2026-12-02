import { expect, test } from "vitest";
import { createTrace, type TraceBuilder } from "vitest-spock";

const spec = "specs/relay/remote-access.spock";
const model = "pair_and_connect";
const alice = ["Alice"];
const studio = ["Studio"];

function issueCode() {
  return createTrace({ next_code: 1 }).step("sign_in", alice).step("signed_in", alice)
    .step("pair", alice).step("access_pair").step("reserve_code").step("issue_pairing")
    .step("pairing_issued").step("show_code", { "issued[Alice]": [1] });
}

function redeem(trace: TraceBuilder) {
  return trace.step("link", [1]).step("redeem_code").step("lookup_code").step("redeem_pairing")
    .step("link_reply", { link_result: "Ok" });
}

function openSocket(trace: TraceBuilder) {
  return trace.step("dial", studio).step("connect_worker", studio).step("upgrade_daemon", studio)
    .step("admitted", studio);
}

function register(trace: TraceBuilder) {
  return trace.step("register_host", studio).step("host_registered", studio);
}

function browser(trace: TraceBuilder, account: string, input: string | Record<string, string>) {
  return trace.step("browser", [account, input]).step("browser_access", [account])
    .step("worker", [account]).step("manager", [account]);
}

function runCommand(trace: TraceBuilder) {
  return browser(trace, "Alice", { RunCommand: "Studio" }).step("daemon_run", alice).step("call_done", alice)
    .step("browser_reply", alice, { "outcomes[Alice]": "Ok" });
}

test("Alice pairs Studio and runs a command", async () => {
  const trace = runCommand(register(openSocket(redeem(issueCode()))));
  await expect(trace).toConformTo(spec, { model });
});

test("a different signed-in account cannot open or run a command on Studio", async () => {
  const trace = register(openSocket(createTrace({ dials: 0 })));
  browser(trace, "Bob", { OpenHost: "Studio" }).step("browser_reply", ["Bob"], { "outcomes[Bob]": "NotFound" });
  browser(trace, "Bob", { RunCommand: "Studio" }).step("browser_reply", ["Bob"], { "outcomes[Bob]": "NotFound", ran: [] });
  await expect(trace).toConformTo(spec, { model: "remote_access" });
});

test("an invalid code is rejected, then the issued code succeeds", async () => {
  const trace = issueCode().step("link", [0]).step("redeem_code").step("lookup_code")
    .step("link_reply", { link_result: "InvalidCode" });
  await expect(redeem(trace)).toConformTo(spec, { model });
});

test("axod keeps its durable link through a crash and reconnects", async () => {
  const trace = register(openSocket(redeem(issueCode()))).step("crash_daemon", studio).step("backoff", studio);
  await expect(runCommand(register(openSocket(trace)))).toConformTo(spec, { model });
});

test("a pairing request without Access stops before the Worker", async () => {
  const trace = createTrace({ sessions: [] }).step("pair", alice)
    .step("access_pair", { "outcomes[Alice]": "NotSignedIn", pairings: [], index: [] });
  await expect(trace).toConformTo(spec, { model });
});

test("an attached browser sees the crash and reconnect", async () => {
  const trace = register(openSocket(redeem(issueCode())));
  browser(trace, "Alice", { OpenHost: "Studio" }).step("browser_reply", alice);
  runCommand(trace).step("crash_daemon", studio).step("presence", { shown: [[["Alice", "Studio"], "Offline"]] });
  trace.step("backoff", studio);
  register(openSocket(trace)).step("presence", { shown: [[["Alice", "Studio"], "Online"]] });
  await expect(trace).toConformTo(spec, { model });
});

test("losing the online notice leaves the browser showing offline", async () => {
  const trace = openSocket(redeem(issueCode()));
  browser(trace, "Alice", { OpenHost: "Studio" }).step("browser_reply", alice);
  register(trace).step("lose_presence", { shown: [[["Alice", "Studio"], "Offline"]] });
  await expect(trace).toConformTo(spec, { model });
});

test("with two Macs, Bob lists only his own and cannot attach to Alice's", async () => {
  const trace = createTrace({ seen: [] });
  browser(trace, "Bob", "ListHosts").step("browser_reply", ["Bob"], { seen: [["Bob", "IMac"]] });
  browser(trace, "Bob", { OpenHost: "Studio" }).step("browser_reply", ["Bob"], { "outcomes[Bob]": "NotFound" });
  await expect(trace).toConformTo(spec, { model: "remote_access" });
});

test("revocation drops the route and subsequent calls are refused", async () => {
  const trace = register(openSocket(redeem(issueCode())));
  browser(trace, "Alice", { RevokeHost: "Studio" }).step("browser_reply", alice, { routes: [] });
  browser(trace, "Alice", { RunCommand: "Studio" }).step("browser_reply", alice, { "outcomes[Alice]": "NotFound", ran: [] });
  trace.step("disconnect", studio).step("backoff", studio);
  trace.step("dial", studio).step("connect_worker", studio).step("upgrade_daemon", studio, { "sockets[Studio]": "Refused" });
  await expect(trace).toConformTo(spec, { model });
});
