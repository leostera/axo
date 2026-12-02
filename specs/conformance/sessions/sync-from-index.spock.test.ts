import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/sessions/sync-from-index.spock";
const a = "Original";

test("a quiet reconnect answers from the verified index without a head read", async () => {
  const trace = createTrace({ records: [a, a] }).step("handshake")
    .step("deliver_frame", { wire: { Synced: [a, a] }, rpc: [], "host.fence": 0 })
    .step("deliver_frame", { "mac.belief": [a, a], "mac.waiting": false });
  await expect(trace).toConformTo(spec, { model: "quiet_reconnect" });
});

test("a lost commit reply leaves the index unverified even when the rewritten file matches it", async () => {
  const trace = createTrace({ records: [a] }).step("handshake").step("deliver_frame").step("deliver_frame")
    .step("write").step("upload").step("deliver_frame", { "host.verified": false })
    .step("deliver_rpc", [{ Store: [0, 0, 1, a] }], { records: [a, a] })
    .step("lose_reply", [{ Stored: [0, "Committed", [a, a]] }]).step("rewrite", { "mac.file": [a] })
    .step("deliver_rpc", [{ RpcFailed: 0 }]).step("deliver_frame").step("handshake")
    .step("deliver_frame", { "host.wait": "Syncing", "host.fence": 1 })
    .step("deliver_rpc", [{ Head: [0, 1] }]).step("deliver_rpc", [{ HeadIs: [0, [a, a]] }])
    .step("deliver_frame", { wire: "Chains" }).step("deliver_frame")
    .step("deliver_rpc", [{ ReadChains: 0 }]).step("deliver_rpc", [{ ChainsRead: [0, [a, a]] }])
    .step("deliver_frame").step("deliver_frame").step("deliver_rpc", [{ Cut: [0, 1, 1, [a]] }])
    .step("deliver_rpc", [{ CutDone: [0, "TruncatedOK", [a]] }])
    .step("deliver_frame", { records: [a], "mac.belief": [a], "mac.waiting": false, "host.verified": true });
  await expect(trace).toConformTo(spec, { model: "index_left_behind" });
});
