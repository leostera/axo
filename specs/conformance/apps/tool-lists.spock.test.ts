import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/apps/tool-lists.spock";

function notifiedDeploy() {
  return createTrace({}).step("deploy", [true]).step("receive_notification")
    .step("list_tools").step("store_tools", { cached: 2, stale: false });
}

test("the next search after a notified deploy sees the new tool", async () => {
  const trace = notifiedDeploy().step("search").step("receive_search")
    .step("receive_results", { seen: { Some: { Results: { tools: 2, stale: false } } } });
  await expect(trace).toConformTo(spec, { model: "tool_lists" });
});

test("a quiet deploy is found after ageing without blocking any search", async () => {
  const trace = notifiedDeploy().step("deploy", [false])
    .step("search").step("receive_search")
    .step("receive_results", { seen: { Some: { Results: { tools: 2, stale: false } } } })
    .step("age").step("search").step("receive_search", { refresh: "ListRequest" })
    .step("receive_results", { seen: { Some: { Results: { tools: 2, stale: true } } } })
    .step("list_tools").step("store_tools", { cached: 3, stale: false })
    .step("search").step("receive_search")
    .step("receive_results", { seen: { Some: { Results: { tools: 3, stale: false } } } });
  await expect(trace).toConformTo(spec, { model: "three_searches" });
});
