import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

// Protocol witnesses: cover important reachable interleavings as well as the universal properties.
// These traces do not pretend to run a process, grant OS permissions, or install an update.
test("a stale generation cannot authorize an update, but a fresh one can", async () => {
  const trace = createTrace({ enabled: false }).step("enable").step("download", { ticket: 1 })
    .step("disable").step("enable", { generation: 3, pending: true });
  const spec = "specs/setup/automatic-updates.spock";
  const model = { model: "consent" };
  await expect(trace).toConformTo(spec, model);

  const staleCommit = createTrace({ enabled: false }).step("enable").step("download")
    .step("disable").step("enable").step("commit");
  expect((await checkTrace(staleCommit, spec, model)).outcome.kind).toBe("diverges");

  trace.step("finish", { restarted: false }).step("download", { ticket: 3 }).step("commit")
    .step("disable").step("finish", { committed: true, restarted: true });
  await expect(trace).toConformTo(spec, model);
});

test("a pin arriving after sleep admission waits for the old writer", async () => {
  const trace = createTrace({ running: 1 }).step("selectIdle").step("admitSleep")
    .step("pin").step("reconcile", { restart: true, running: 1 })
    .step("exit", { running: 0 }).step("launch", { running: 1 }).step("close", { open: false });
  await expect(trace).toConformTo("specs/setup/pinned-sessions.spock", { model: "pins" });
});

test("a reconnect after a lost receipt does not repeat a resume", async () => {
  const trace = createTrace({ pending: true }).step("connect", { pending: false, sent: 1 })
    .step("disconnect").step("connect", { connected: true, sent: 1 });
  await expect(trace).toConformTo("specs/setup/restart-continuation.spock", { model: "recovery" });
});

test("an old readiness reply cannot overwrite the second generation", async () => {
  const trace = createTrace({ applied: 0 }).step("startCheck").step("startCheck")
    .step("currentGranted", { applied: 2 }).step("staleReply", { granted: true, applied: 2 })
    .step("request").step("lostReceipt", { owned: 1 }).step("untrusted", { owned: 1, untrustedStarted: 0 })
    .step("finishRequest", { owned: 0 }).step("request", { owned: 1, receipt: true, requests: 2 })
    .step("finishRequest", { owned: 0 });
  const spec = "specs/setup/readiness.spock";
  const model = { model: "readiness" };
  await expect(trace).toConformTo(spec, model);

  const stillOwned = createTrace({ owned: 0 }).step("request").step("lostReceipt").step("request");
  expect((await checkTrace(stillOwned, spec, model)).outcome.kind).toBe("diverges");
});

test("an overdue send still owns the timer slot until it completes", async () => {
  const trace = createTrace({ slot: true }).step("tick").step("deadline", { closed: true, claimed: true })
    .step("complete", { delivered: 1, slot: true }).step("retire", { slot: false });
  await expect(trace).toConformTo("specs/setup/session-timers.spock", { model: "timer" });
});
