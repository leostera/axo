import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const elicitation = (name: string) => `specs/elicitations/${name}.spock`;
const questions = "specs/cancellation/questions.spock";
const safe = { model: "safe" };

test("tools ask: the agent's own Allow is refused; a fresh tool Allow works", async () => {
  const trace = createTrace({})
    .step("ask_own").step("answer", [4, "Allow"]).step("return_outcome", [4])
    .step("call", ["Pay", "Omitted", true], { result: { Some: "RefusedArgument" }, run_count: 0 })
    .step("call", ["Pay", "Omitted", false]).step("answer", [2, "Allow"])
    .step("return_outcome", [2]).step("act", { run_count: 1 });
  await expect(trace).toConformTo(elicitation("tools-ask"), safe);
});

test("tools ask: an unflagged scroll runs without a card", async () => {
  await expect(createTrace({}).step("call", ["Scroll", "Omitted", false], { cards: [] })
    .step("act", { run_count: 1 })).toConformTo(elicitation("tools-ask"), safe);
});

test("tools ask: navigation invalidates the displayed payment", async () => {
  const trace = createTrace({}).step("call", ["Pay", "Omitted", false]).step("navigate")
    .step("answer", [1, "Allow"]).step("return_outcome", [1], {
      result: { Some: "WindowChanged" }, queued: [], run_count: 0,
    });
  await expect(trace).toConformTo(elicitation("tools-ask"), safe);
});

test("tools ask: a payment attempted inside a script is refused", async () => {
  await expect(createTrace({}).step("script", ["Pay"], { queued: [], result: { Some: "ScriptNeedsPerson" } }))
    .toConformTo(elicitation("tools-ask"), safe);
});

test("tools ask: explicit confirmation asks before a scroll; denial runs nothing", async () => {
  const trace = createTrace({}).step("call", ["Scroll", "Yes", false], { cards: [1], queued: [] })
    .step("answer", [1, "Deny"]).step("return_outcome", [1], { result: { Some: "Declined" }, run_count: 0 });
  await expect(trace).toConformTo(elicitation("tools-ask"), safe);
});

test("tools ask: an unattended tool request cannot produce an act", async () => {
  const trace = createTrace({}).step("call", ["Pay", "Omitted", false]).step("act");
  expect((await checkTrace(trace, elicitation("tools-ask"), safe)).outcome.kind).toBe("diverges");
});

test("Linux sudo: consent and the owned helper precede the single delivery", async () => {
  const trace = createTrace({}).step("request", ["CommandB"]).step("show_card")
    .step("answer", ["ConsentCard", "Accept"]).step("resolve").step("launch").step("bind_owned").step("show_card")
    .step("answer", ["PasswordCard", "Accept"]).step("resolve").step("deliver", { delivered: 1, leaked: false })
    .step("answer", ["PasswordCard", "Accept"]).step("resolve", { sent: 1 }).step("exit");
  await expect(trace).toConformTo(elicitation("linux-sudo-input"), safe);
});

test("Linux sudo: a foreign helper cannot bind even if its nonce matches", async () => {
  const trace = createTrace({}).step("request", ["CommandA"]).step("show_card")
    .step("answer", ["ConsentCard", "Accept"]).step("resolve").step("launch")
    .step("offer_foreign_helper", [true]).step("bind_foreign", { phase: "Done" }).step("show_card");
  expect((await checkTrace(trace, elicitation("linux-sudo-input"), safe)).outcome.kind).toBe("diverges");
});

test("ask rules: archive runs by rule until revocation is acknowledged", async () => {
  const trace = createTrace({}).step("request", ["Archive"]).step("show_card").step("answer", ["Always", "Device"])
    .step("receive_answer", [[1, "Always", { id: 1, reply: "Always", key: "Device" }]], { ran: 1 })
    .step("request", ["Archive"], { ran: 2 }).step("revoke", [1]).step("apply_revoke", [1]).step("acknowledge_revoke", [1])
    .step("request", ["Archive"], { waiting: { Some: 3 }, ran: 2 }).step("show_card", { card: true });
  await expect(trace).toConformTo(elicitation("ask-rules"), safe);
});

test("ask rules: the first payment's signature cannot approve a second", async () => {
  const signature = { id: 1, reply: "Once", key: "FaceId" };
  const trace = createTrace({}).step("request", ["Pay"]).step("show_card").step("answer", ["Once", "FaceId"])
    .step("receive_answer", [[1, "Once", signature]], { ran: 1 })
    .step("request", ["Pay"]).step("show_card").step("replay", [1, 2, false])
    .step("receive_answer", [[2, "Once", signature]], { ran: 1, waiting: { Some: 2 } });
  await expect(trace).toConformTo(elicitation("ask-rules"), safe);
});

test("ask the person: an authenticated phone confirmation dismisses both cards", async () => {
  const trace = createTrace({}).step("ask", ["Confirm"]).step("show_phone", ["Confirm"]).step("show_mac", ["Confirm"])
    .step("phone_answer", ["Confirm", "Allow"]).step("relay_answer", ["Confirm"])
    .step("receive_phone", ["Confirm"], { "requests[Confirm].stage": { Settled: "Allowed" } })
    .step("dismiss_phone", ["Confirm"]).step("dismiss_mac", ["Confirm"], { "requests[Confirm].mac": "Dismissed" })
    .step("return_receipt", ["Confirm"]);
  await expect(trace).toConformTo(elicitation("ask-the-person"), safe);
});

function inputRequest() {
  return createTrace({}).step("ask", ["Input"]).step("show_phone", ["Input"]);
}
function submitInput(trace: ReturnType<typeof createTrace>) {
  return trace.step("phone_answer", ["Input", "Fill"]).step("relay_answer", ["Input"], { cloud_saw_value: false })
    .step("receive_phone", ["Input"]).step("fill");
}

test("ask the person: the field receives the value, not the cloud or the agent's read", async () => {
  const trace = submitInput(inputRequest()).step("fill_done", { field: true }).step("return_receipt", ["Input"])
    .step("read_window").step("read_field").step("return_read", { redacted_read: true, agent_saw_value: false });
  await expect(trace).toConformTo(elicitation("ask-the-person"), safe);
});

test("ask the person: a local script cannot settle the question; the signed app can deny", async () => {
  const trace = createTrace({}).step("ask", ["Confirm"]).step("show_mac", ["Confirm"])
    .step("forge_allow", ["Confirm"]).step("receive_shell", ["Confirm"], { "requests[Confirm].stage": "Pending" })
    .step("mac_answer", ["Confirm", "Deny"]).step("receive_mac", ["Confirm"], { "requests[Confirm].stage": { Settled: "Denied" } });
  await expect(trace).toConformTo(elicitation("ask-the-person"), safe);
});

test("ask the person: navigation invalidates the input target", async () => {
  const trace = submitInput(inputRequest().step("navigate")).step("fill_done", {
    field: false, "requests[Input].stage": { Settled: "Cancelled" },
  }).step("return_receipt", ["Input"]);
  await expect(trace).toConformTo(elicitation("ask-the-person"), safe);
});

function login() {
  return createTrace({}).step("login").step("bind").step("shim_open").step("show_cards", ["Shim"]);
}

test("open a link: phone sign-in returns the callback to the command", async () => {
  const trace = login().step("open_phone", ["Shim"]).step("sign_in", ["Shim"])
    .step("admit_callback", ["Shim"]).step("connect", ["Shim"], { command: "SignedIn" }).step("finish_delivery", ["Shim"]);
  await expect(trace).toConformTo(elicitation("open-a-link"), safe);
});

test("open a link: web paste returns an outcome without exposing the callback", async () => {
  const trace = login().step("print_link").step("record_output").step("pass_link").step("request_link")
    .step("show_cards", ["AgentLink"]).step("paste_address", ["AgentLink"])
    .step("admit_callback", ["AgentLink"]).step("connect", ["AgentLink"]).step("finish_delivery", ["AgentLink"])
    .step("return_outcome", { agent_outcome: { Some: "Opened" }, agent_saw_code: false });
  await expect(trace).toConformTo(elicitation("open-a-link"), safe);
});

test("open a link: a redirect to a different local service is refused", async () => {
  const trace = login().step("open_phone", ["Shim"]).step("wrong_redirect", ["Shim"])
    .step("admit_callback", ["Shim"], { other_service_hit: false, "requests[Shim].connecting": 0 });
  await expect(trace).toConformTo(elicitation("open-a-link"), safe);
});

test("open a link: taking over the command's port grants no callback", async () => {
  const trace = login().step("give_up").step("unbind").step("take_port").step("open_phone", ["Shim"])
    .step("sign_in", ["Shim"]).step("admit_callback", ["Shim"], { agent_saw_code: false, "requests[Shim].connecting": 0 });
  await expect(trace).toConformTo(elicitation("open-a-link"), safe);
});

test("cancellation: the asker leaves and the card disappears", async () => {
  const trace = createTrace({}).step("ask", ["A1"]).step("open_question", ["A1"]).step("show_card", ["A1"])
    .step("hang_up", ["A1"]).step("connection_closed", ["A1"]).step("dismiss_card", ["A1"], { "connections[A1].card": false });
  await expect(trace).toConformTo(questions, safe);
});

test("cancellation: the second asker can be answered after the first cancels", async () => {
  const trace = createTrace({}).step("ask", ["A1"]).step("ask", ["A2"])
    .step("open_question", ["A1"]).step("open_question", ["A2"]).step("show_card", ["A1"]).step("show_card", ["A2"])
    .step("cancel", ["A1"]).step("request_cancelled", ["A1"]).step("dismiss_card", ["A1"]).step("hear_outcome", ["A1"])
    .step("answer", ["A2"]).step("resolve_answer", ["A2"]).step("dismiss_card", ["A2"]).step("hear_outcome", ["A2"], {
      "connections[A1].outcome": { Some: "Cancelled" }, "connections[A2].outcome": { Some: "Accepted" },
    });
  await expect(trace).toConformTo(questions, safe);
});
