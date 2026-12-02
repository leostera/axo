import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/relay/account-gateway.spock";
const model = "account_gateway";

function exportApps() {
  return createTrace({ imported: false }).step("call", ["Gmail"]).step("apps_call");
}

function importApps() {
  return exportApps().step("export_apps").step("receive_export", { grant: true, log: [0] });
}

test("the first Gmail call moves the account and confirms deletion", async () => {
  const trace = importApps().step("serve", { log: [0, 1] }).step("confirm_moved")
    .step("receive_confirmation", { confirmed: true }).step("external_call", { gmail_calls: [1] })
    .step("external_reply").step("session_reply", { last: "Ok" });
  await expect(trace).toConformTo(spec, { model });
});

test("a gateway crash before confirmation keeps the history and retries on the next call", async () => {
  const trace = importApps().step("serve").step("crash_gateway", { imported: true, grant: true, log: [0, 1] })
    .step("deadline", { last: "Deadline" }).step("call", ["Gmail"]).step("apps_call")
    .step("serve", { log: [0, 1, 2] }).step("confirm_moved").step("receive_confirmation", { confirmed: true });
  await expect(trace).toConformTo(spec, { model });
});

test("a lost export fails the first call and the next can import", async () => {
  const trace = exportApps().step("lose_export").step("receive_export", { imported: false })
    .step("session_reply", { last: "Retry" }).step("call", ["Gmail"]).step("apps_call")
    .step("export_apps").step("receive_export", { imported: true, log: [0] });
  await expect(trace).toConformTo(spec, { model });
});

test("a laptop paired after the move appears in the gateway's Mac list", async () => {
  const trace = importApps().step("serve").step("confirm_moved").step("receive_confirmation")
    .step("external_call").step("external_reply").step("session_reply")
    .step("pair_laptop").step("macs_changed").step("call", [{ Bash: "Laptop" }]).step("apps_call")
    .step("serve").step("external_call", { host_calls: [2] })
    .step("external_reply").step("session_reply", { last: "Ok" });
  await expect(trace).toConformTo(spec, { model });
});

test("a revoked Mac refuses calls even if the list update was lost", async () => {
  const trace = createTrace({ imported: false }).step("call", [{ Bash: "Studio" }]).step("apps_call")
    .step("export_apps").step("receive_export").step("serve").step("gateway_macs").step("macs_list").step("serve")
    .step("external_call").step("external_reply").step("session_reply")
    .step("revoke", ["Studio"]).step("host_revoke").step("lose_macs_changed")
    .step("call", [{ Bash: "Studio" }]).step("apps_call").step("serve").step("external_call", { host_calls: [1] })
    .step("external_reply").step("session_reply", { last: "Offline" });
  await expect(trace).toConformTo(spec, { model });
});

test("an account with no apps is asked to sign in", async () => {
  const trace = exportApps().step("export_apps").step("receive_export", { imported: true, grant: false })
    .step("serve").step("session_reply", { last: "NeedsSignIn" });
  await expect(trace).toConformTo(spec, { model: "no_apps" });
});
