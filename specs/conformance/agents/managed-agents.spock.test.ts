import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const SPEC = "specs/agents/managed-agents.spock";
const MODEL = { model: "managed_agents" };

test("resending a submission after an unknown outcome delivers it at most once and settles its Task", async () => {
  const trace = createTrace({ s1: "Absent", s1_deliveries: 0, s1_task: "NoTask" })
    .step("submit_s1", { s1: "Running", s1_durable: true, s1_deliveries: 1 })
    .step("create_task_s1", { s1_task: "Working" })
    .step("resend_s1_same", { s1_deliveries: 1 })
    .step("resend_s1_conflict", { conflict_accepted: false })
    .step("complete_turn", { s1: "Completed", s1_task: "TaskCompleted" });
  await expect(trace).toConformTo(SPEC, MODEL);

  const taskBeforeDurable = createTrace({ s1: "Absent", s1_durable: false })
    .step("create_task_s1");
  expect((await checkTrace(taskBeforeDurable, SPEC, MODEL)).outcome.kind).toBe("diverges");
});

test("a steer joins the running turn and finishes or cancels with it", async () => {
  const completesTogether = createTrace({ s1: "Absent", s2: "Absent" })
    .step("submit_s1", { s1: "Running" })
    .step("submit_s2_steer", { s2: "Running", s2_delivery: "Steer", s2_has_receipt: true })
    .step("complete_turn", { s1: "Completed", s2: "Completed" });
  await expect(completesTogether).toConformTo(SPEC, MODEL);

  const cancelsTogether = createTrace({ s1: "Absent", s2: "Absent" })
    .step("submit_s1", { s1: "Running" })
    .step("submit_s2_steer", { s2: "Running", s2_delivery: "Steer" })
    .step("cancel_s1", { s1: "Cancelled", s2: "Cancelled" });
  await expect(cancelsTogether).toConformTo(SPEC, MODEL);
});

test("a stale cancel never stops an unseen turn, and a queued cancel is tombstoned", async () => {
  const staleCancelIgnored = createTrace({ s1: "Absent", unseen_running: false })
    .step("submit_s1", { s1: "Running" })
    .step("complete_turn", { s1: "Completed" })
    .step("start_unseen_turn", { unseen_running: true })
    .step("cancel_s1", { unseen_running: true, unseen_stopped: false });
  await expect(staleCancelIgnored).toConformTo(SPEC, MODEL);

  const queuedCancelTombstoned = createTrace({ s1: "Absent", s2: "Absent" })
    .step("submit_s1", { s1: "Running" })
    .step("submit_s2_followup", { s2: "Queued" })
    .step("cancel_s2_queued", { s2: "Cancelled", s2_tombstoned: true })
    .step("complete_turn", { s1: "Completed", s2: "Cancelled" });
  await expect(queuedCancelTombstoned).toConformTo(SPEC, MODEL);
});

test("interrupt stops the running turn and a controller cannot answer input_required", async () => {
  const trace = createTrace({ s1: "Absent", waiting_person: false })
    .step("submit_s1", { s1: "Running" })
    .step("ask_person", { waiting_person: true })
    .step("controller_submits_answer", { waiting_person: true, controller_answered: false })
    .step("person_answers", { waiting_person: false })
    .step("submit_s2_interrupt", { s1: "Cancelled", s2: "Running", s2_delivery: "Interrupt" })
    .step("archive_agent", { archived: true, s1: "Cancelled", s2: "Cancelled" });
  await expect(trace).toConformTo(SPEC, MODEL);
});
