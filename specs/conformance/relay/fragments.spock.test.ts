import { expect, test } from "vitest";
import { createTrace } from "vitest-spock";

const spec = "specs/relay/relay-fragments.spock";
const model = "relay_fragments";

function uploading() {
  return createTrace({ sender_epoch: 1 })
    .step("send", ["Large", "Upload"])
    .step("transmit")
    .step("receive", { "partial[1]": { count: 3, got: [0], epoch: 1 } });
}

const delivery = (message: number) => ({ message, entry: { count: 3, got: [0, 1, 2], epoch: 1 } });

test("a large upload only reaches the parser after its third fragment", async () => {
  const trace = uploading().step("transmit").step("receive", { delivered: [] })
    .step("transmit").step("receive", { delivered: [delivery(1)] });
  await expect(trace).toConformTo(spec, { model });
});

test("a reply overtakes a started upload, without mixing their fragments", async () => {
  const trace = uploading().step("send", ["Large", "Reply"]);
  for (let i = 0; i < 2; i++) trace.step("transmit").step("receive", { delivered: [] });
  trace.step("transmit").step("receive", { delivered: [delivery(2)] })
    .step("transmit").step("receive")
    .step("transmit").step("receive", { delivered: [delivery(2), delivery(1)] });
  await expect(trace).toConformTo(spec, { model });
});

test("abandoning an upload releases its partial slot", async () => {
  const trace = uploading().step("abandon").step("receive", { partial: [], discarded: [1], receiver_epoch: 1 });
  await expect(trace).toConformTo(spec, { model });
});

test("an oversized fragment closes the socket rather than allocating a partial", async () => {
  const trace = createTrace({ sender_epoch: 1 }).step("send_oversized").step("transmit")
    .step("receive", { refused: 1, partial: [], receiver_epoch: 2 })
    .step("close", { sender_epoch: 2 });
  await expect(trace).toConformTo(spec, { model });
});
