import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/sessions/push-migration.spock";

test("a protocol-2 fallback keeps receiving during a rollout", async () => {
  const trace = createTrace({ release: "Preparatory" }).step("connect")
    .step("deliver", [{ Hello: ["Three", 1] }]).step("deliver", [{ Invalid: 1 }])
    .step("deliver", [{ Hello: ["Two", 1] }]).step("deliver", [{ Welcome: ["Two", 1, false] }])
    .step("deliver", ["Subscribe"]).step("deliver", [{ Subscribed: 0 }]).step("deliver", [{ Head: [1, 0] }])
    .step("deploy").step("deliver", [{ UpdateHost: "HostPush" }]).step("deliver", [{ UpdateAccount: "HostPush" }])
    .step("commit").step("deliver", [{ Notify: 1 }]).step("deliver", [{ Head: [1, 1] }], { "client.head": 1 });
  await expect(trace).toConformTo(spec, { model: "push_migration" });
});

test("rollback closes the protocol-3 host socket and reconnects on protocol 2", async () => {
  const trace = createTrace({ release: "HostPush" }).step("connect")
    .step("deliver", [{ Hello: ["Three", 1] }]).step("deliver", [{ Welcome: ["Three", 1, false] }])
    .step("deliver", [{ HostHello: 1 }]).step("deliver", [{ HostWelcome: [1, 0] }])
    .step("rollback").step("deliver", [{ UpdateHost: "Preparatory" }]).step("deliver", [{ UpdateAccount: "Preparatory" }])
    .step("deliver", [{ HostRefused: 1 }]).step("deliver", [{ Hello: ["Three", 2] }])
    .step("deliver", [{ Invalid: 2 }]).step("deliver", [{ Hello: ["Two", 2] }])
    .step("deliver", [{ Welcome: ["Two", 2, false] }]).step("deliver", ["Subscribe"])
    .step("deliver", [{ Subscribed: 0 }]).step("commit").step("deliver", [{ Notify: 1 }])
    .step("deliver", [{ Head: [2, 1] }], { "client.head": 1 });
  await expect(trace).toConformTo(spec, { model: "from_deployed" });
});

test("an old tab still parses the welcome frame after deployment", async () => {
  const trace = createTrace({ release: "Preparatory" }).step("deploy")
    .step("deliver", [{ UpdateHost: "HostPush" }]).step("deliver", [{ UpdateAccount: "HostPush" }])
    .step("connect").step("deliver", [{ Hello: ["Two", 1] }])
    .step("deliver", [{ Welcome: ["Two", 1, false] }]).step("deliver", ["Subscribe"])
    .step("deliver", [{ Subscribed: 0 }]).step("commit").step("deliver", [{ Notify: 1 }])
    .step("deliver", [{ Head: [1, 1] }], { "client.head": 1, "client.broken": false });
  await expect(trace).toConformTo(spec, { model: "old_tab" });
});
