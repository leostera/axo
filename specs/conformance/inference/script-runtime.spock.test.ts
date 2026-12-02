import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const spec = "specs/inference/script-runtime.spock";
const model = "script_runtime";

test("deadline, reap, then retry", async () => {
  const trace = createTrace({})
    .step("start")
    .step("loaded", { phase: "Running", owned: true, computing: true })
    .step("deadline", { phase: "Retiring", owned: true, computing: true })
    .step("kill_and_reap", { phase: "Idle", owned: false, computing: false })
    .step("start")
    .step("loaded")
    .step("complete")
    .step("unload")
    .step("kill_and_reap", { phase: "Idle", retired: 2, operations: 2, judge_model: "Clef" });
  await expect(trace).toConformTo(spec, { model });
});

test("a timed-out operation cannot admit its successor before the OS wait completes", async () => {
  const trace = createTrace({}).step("start").step("loaded").step("deadline").step("start");
  expect((await checkTrace(trace, spec, { model })).outcome.kind).toBe("diverges");
});
