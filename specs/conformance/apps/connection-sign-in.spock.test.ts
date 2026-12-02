import { expect, test } from "vitest";
import { checkTrace, createTrace, type Trace } from "vitest-spock";

const spec = "specs/apps/connection-sign-in.spock";

function register(person: string) {
  const trace = createTrace({}).step("add", [person]);
  for (let i = 0; i < 4; i++) trace.step("registration", [person]);
  return trace;
}

function open(trace: Trace, person: string) {
  return trace.step("open", [person, person])
    .step("open_redirect", [0]).step("open_redirect", [0]).step("open_redirect", [0]);
}

function approveAndFollow(trace: Trace, person: string) {
  return trace.step("approve", [person, 0]).step("authorize", [0]).step("authorize", [0])
    .step("follow", [person, 0]).step("callback", [0]);
}

function redeem(trace: Trace) {
  return trace.step("callback", [0]).step("callback", [0])
    .step("callback", [0], { alarms: ["alice"] }).step("callback", [0]).step("callback", [0]);
}

test("add Linear mid-task and redeem the code in the right account", async () => {
  const trace = redeem(approveAndFollow(open(register("alice"), "alice"), "alice"));
  await expect(trace).toConformTo(spec, { model: "sign_in_and_retry" });
});

test("without dynamic registration, save a client by hand before opening the link", async () => {
  const trace = register("alice").step("enter_client", ["alice"]);
  for (let i = 0; i < 4; i++) trace.step("save_client", ["alice"]);
  await expect(redeem(approveAndFollow(open(trace, "alice"), "alice")))
    .toConformTo(spec, { model: "manual_registration" });
});

test("the consent page does not carry the other browser's flow cookie", async () => {
  const trace = approveAndFollow(open(register("mallory"), "mallory"), "alice");
  trace.step("callback", [0], { attempts: [], service_tokens: [], alarms: [] });
  await expect(trace).toConformTo(spec, { model: "two_accounts" });
});

test("the next refresh drops a revoked grant", async () => {
  const trace = redeem(approveAndFollow(open(register("alice"), "alice"), "alice"));
  trace.step("revoke").step("refresh_due", ["alice"]).step("refresh", ["alice"])
    .step("refresh", ["alice"], {
      conns: [["alice", {
        stage: "NeedsSignIn", client: { Some: { Registered: "alice" } }, secret: "None",
        grant: "None", generation: 1,
      }]],
    });
  await expect(trace).toConformTo(spec, { model: "sign_in_and_retry" });
});

test("the checker rejects claiming a grant was installed after an unmatched callback", async () => {
  const trace = approveAndFollow(open(register("mallory"), "mallory"), "alice")
    .step("callback", [0], { alarms: ["mallory"] });
  expect((await checkTrace(trace, spec, { model: "two_accounts" })).outcome.kind).toBe("diverges");
});
