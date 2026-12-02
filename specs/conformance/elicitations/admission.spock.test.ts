import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const safe = { model: "safe" };
const spec = (name: string) => `specs/elicitations/${name}.spock`;

test("account access: no enrollment needed, but an expired session cannot answer", async () => {
  await expect(createTrace({}).step("answer", { accepted: 1, pending: false }))
    .toConformTo(spec("account-access"), safe);
  const expired = createTrace({}).step("sign_out").step("answer");
  expect((await checkTrace(expired, spec("account-access"), safe)).outcome.kind).toBe("diverges");
});

test("approval turn: Send queues while the answer is in flight and after its acknowledgement", async () => {
  const trace = createTrace({}).step("ask").step("yes").step("send", { answering: true, queued: 1 })
    .step("acknowledged", { accepted: true, protected: true }).step("send", { queued: 2 })
    .step("settled", { protected: false });
  await expect(trace).toConformTo(spec("approval-turn"), safe);
});

test("global inbox: taps only display; the explicit answer clears all devices", async () => {
  const trace = createTrace({}).step("request", { devices: [true, true, true] })
    .step("notification_click", { approvals: 0, pending: true })
    .step("answer", { devices: [false, false, false], approvals: 1 });
  await expect(trace).toConformTo(spec("global-inbox"), safe);
});

test("push: the durable attempt survives a crash, and a tap grants no authority", async () => {
  const dispatched = createTrace({}).step("enable").step("dispatch").step("crash")
    .step("notification_tap", { claimed: true, attempts: 1, approvals: 0 });
  await expect(dispatched).toConformTo(spec("push"), safe);
  dispatched.step("dispatch");
  expect((await checkTrace(dispatched, spec("push"), safe)).outcome.kind).toBe("diverges");
});

test("notification actions: a truncated preview is never actionable", async () => {
  const trace = createTrace({}).step("opt_in").step("long_question").step("send", { actionable: false })
    .step("default_tap", { pending: true, answers: 0 });
  await expect(trace).toConformTo(spec("notification-actions"), safe);
});

test("notification replies: reconnect does not reset an uncertain dispatch", async () => {
  const trace = createTrace({}).step("notify").step("unlock").step("reply", { claimed: true, dispatches: 1 })
    .step("reconnect", { pending: true, claimed: true });
  await expect(trace).toConformTo(spec("notification-replies"), safe);
  trace.step("reply");
  expect((await checkTrace(trace, spec("notification-replies"), safe)).outcome.kind).toBe("diverges");
});
