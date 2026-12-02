import { expect, test } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";

const lease = "specs/relay/host-lease.spock";
const link = "specs/relay/link-lifecycle.spock";

function onlineMac() {
  return createTrace({ online: false })
    .step("connect")
    .step("open", { online: true, route: 1 })
    .step("accept", { socket: "Connected" });
}

test("a laptop waking on another network replaces its still-leased socket", async () => {
  const trace = onlineMac()
    .step("drop_silently")
    .step("connect")
    .step("open", { online: true, route: 2, fenced: 1 })
    .step("close", { route: 2, online: true })
    .step("accept", { socket: "Connected" });
  await expect(trace).toConformTo(lease, { model: "host_lease" });
});

test("a Mac loses power without a close; the lease fences the route", async () => {
  const trace = onlineMac()
    .step("power_off", { online: true })
    .step("expire", { online: false, fenced: 1 })
    .step("close", { socket: "PoweredOff" });
  await expect(trace).toConformTo(lease, { model: "host_lease" });
});

test("unlink finishes even when the CLI disconnects or secret deletion fails", async () => {
  const trace = createTrace({ linked: true, credential: true })
    .step("unlink")
    .step("lose_receipt")
    .step("commit", { linked: false, admission: true })
    .step("close_admission", { admission: false })
    .step("orphan", { phase: "Done", credential: true, ack: false });
  await expect(trace).toConformTo(link, { model: "unlink" });
});

test("unlink cannot acknowledge while the old relay still admits work", async () => {
  const trace = createTrace({ linked: true }).step("unlink").step("commit", { ack: true });
  const report = await checkTrace(trace, link, { model: "unlink" });
  expect(report.outcome.kind).toBe("diverges");
});
