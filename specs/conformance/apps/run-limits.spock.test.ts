import { expect, test, vi } from "vitest";
import { checkTrace, createTrace } from "vitest-spock";
import { RunScope } from "../../../packages/axo-api-worker/src/apps/run-scope";
import { ToolDispatcher } from "../../../packages/axo-api-worker/src/apps/runner";

// No Worker RPC in this test: exercise the real dispatch and cancellation code in-process.
vi.mock("cloudflare:workers", () => ({ RpcTarget: class {} }));

const spec = "specs/apps/run-limits.spock";
const model = "two_calls";

test("closing rejects the queued call and waits for the admitted caller's cleanup", async () => {
  const scope = new RunScope({ maxConcurrentCalls: 1, maxToolCalls: 2, timeoutMs: 1000, maxOutputBytes: 1024 }, () => 0);
  const cleanup = Promise.withResolvers<void>();
  const trace = createTrace({ started: 0, owned: 0 });
  let owned = 0;
  const dispatcher = new ToolDispatcher(async () => {
    owned++;
    const unregister = scope.onCancel(() => cleanup.promise);
    try { await cleanup.promise; } finally { unregister(); owned--; }
  }, scope);

  trace.step("admit");
  const active = dispatcher.call("fixture", "first", "{}");
  trace.step("dispatch", { started: dispatcher.dispatched, owned });
  const queued = dispatcher.call("fixture", "second", "{}");
  trace.step("admit", { queued: dispatcher.pending - owned });

  dispatcher.close();
  const closed = scope.close().then(() => trace.step("closed", { queued: dispatcher.pending, owned }));
  trace.step("end_run", { starts_at_close: dispatcher.dispatched, queued: dispatcher.pending - owned });
  await expect(queued).rejects.toThrow("ended");
  cleanup.resolve();
  await active;
  trace.step("complete", { active: dispatcher.pending, owned });
  await closed;
  await expect(trace).toConformTo(spec, { model });
});

test("the checker rejects starting a queued call after closure", async () => {
  const trace = createTrace({ started: 0 }).step("admit").step("end_run").step("dispatch");
  // An infrastructure error must not count as detection of the bad trace.
  const report = await checkTrace(trace, spec, { model });
  expect(report.outcome.kind).toBe("diverges");
});
