import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const spec = "specs/inference/cloud-routing.spock";
const model = "routing";

test("a cooling primary is skipped and a successful fallback stays sticky through tools", async () => {
  const trace = createTrace({})
    .step("prior_cooldown", { cooling0: true })
    .step("dispatch", { phase: "Choosing", next_route: 1, attempted: 0 })
    .step("dispatch", { phase: "Running", route: 1, attempted: 1 })
    .step("tool", { route: 1, tool_rounds: 1 })
    .step("tool", { route: 1, tool_rounds: 2 })
    .step("complete", { phase: "Complete", cancel_cooled: false });
  await expect(trace).toConformTo(spec, { model });
});

test("provider failures walk the explicit chain once and exhaust", async () => {
  const trace = createTrace({})
    .step("dispatch", { route: 0 }).step("fail", { cooling0: true })
    .step("dispatch", { route: 1 }).step("fail", { cooling1: true })
    .step("dispatch", { route: 2 }).step("fail", { cooling2: true })
    .step("exhaust", { phase: "Exhausted", attempted: 3 });
  await expect(trace).toConformTo(spec, { model });
});

test("clear is immediate but cannot cause an already-failed target to be retried in the same turn", async () => {
  const trace = createTrace({})
    .step("dispatch", { route: 0 }).step("fail", { cooling0: true })
    .step("clear", { cooling0: false }).step("dispatch", { route: 1 })
    .step("complete");
  await expect(trace).toConformTo(spec, { model });
  expect((await checkTrace(createTrace({}).step("dispatch").step("fail").step("dispatch", { route: 0 }), spec, { model })).outcome.kind).toBe("diverges");
});

test("cancellation cannot dispatch another target or become a cooldown", async () => {
  const trace = createTrace({}).step("dispatch").step("cancel", { phase: "Cancelled", cancel_cooled: false });
  await expect(trace).toConformTo(spec, { model });
  expect((await checkTrace(trace.step("dispatch"), spec, { model })).outcome.kind).toBe("diverges");
});
