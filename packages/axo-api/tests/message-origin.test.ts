import assert from "node:assert/strict";
import { test } from "node:test";
import { changeQueue, messageOriginSchema, queueItemSchema, queueRequestSchema, sharedMessageSchema } from "../src/index.ts";

test("messageOriginSchema validates all structured origin variants and enforces bounds", () => {
  const mcpfsEvent = messageOriginSchema.parse({
    kind: "mcpfs_event",
    server: "stripe",
    eventName: "upstream.event",
    eventType: "payment_intent.succeeded",
    eventId: "evt_123",
    cursor: "seq:42",
    label: "billing watch",
    resourceUri: "stripe://payments/pi_123",
    subscriptionId: "sub_evt_1",
    timestamp: "2026-12-23T02:00:00.000Z",
    display: {
      title: "Payment succeeded",
      detail: "$42.00 · acme@example.com",
      tone: "success",
      icon: "💳",
      url: "https://dashboard.stripe.com/payments/pi_123",
    },
    payload: { amount: 4200, currency: "usd" },
  });
  assert.equal(mcpfsEvent.kind, "mcpfs_event");
  assert.equal(mcpfsEvent.display?.title, "Payment succeeded");

  const agentAnon = messageOriginSchema.parse({ kind: "agent" });
  assert.equal(agentAnon.kind, "agent");
  assert.equal(agentAnon.sender, undefined);

  const agentWithSender = messageOriginSchema.parse({
    kind: "agent",
    sender: {
      id: "axo_cloud:550e8400-e29b-41d4-a716-446655440000",
      name: "Ask Axo",
      emoji: "🦊",
    },
  });
  assert.equal(agentWithSender.kind, "agent");
  assert.equal(agentWithSender.sender?.emoji, "🦊");

  const supervision = messageOriginSchema.parse({
    kind: "supervision",
    event: "completed",
    workerId: "macbook:sess-123",
    workerName: "API Tests",
    workerEmoji: "🧪",
    supervisionId: "sup_abc123",
    reason: "All 42 tests passed.",
  });
  assert.equal(supervision.kind, "supervision");
  assert.equal(supervision.event, "completed");

  const timer = messageOriginSchema.parse({
    kind: "timer",
    timerId: "tmr_1",
    label: "Check CI",
  });
  assert.equal(timer.kind, "timer");
  assert.equal(timer.label, "Check CI");

  // Rejects unknown kinds, invalid supervision states, empty display title, and oversized fields.
  assert.equal(messageOriginSchema.safeParse({ kind: "human" }).success, false);
  assert.equal(messageOriginSchema.safeParse({ kind: "supervision", event: "paused" }).success, false);
  assert.equal(
    messageOriginSchema.safeParse({
      kind: "mcpfs_event",
      eventName: "upstream.event",
      display: { title: "" },
    }).success,
    false,
  );
  assert.equal(
    messageOriginSchema.safeParse({
      kind: "agent",
      sender: { name: "x".repeat(121) },
    }).success,
    false,
  );
});

test("sharedMessageSchema accepts optional structured origin while keeping absence untouched", () => {
  const withoutOrigin = sharedMessageSchema.parse({
    id: "m-1",
    role: "user",
    text: "Hello",
    timestamp: 1_735_000_000_000,
    tool: null,
    images: [],
  });
  assert.equal("origin" in withoutOrigin, false);

  const withOrigin = sharedMessageSchema.parse({
    id: "m-2",
    role: "user",
    text: "Please check the build.",
    timestamp: 1_735_000_001_000,
    tool: null,
    images: [],
    origin: {
      kind: "agent",
      sender: { name: "Ask Axo", emoji: "🦊" },
    },
  });
  assert.equal(withOrigin.origin?.kind, "agent");
});

test("queueItemSchema and changeQueue carry optional structured origin while omitting it for human follow-ups", () => {
  const hostId = "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49";
  const sessionId = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
  const origin = {
    kind: "agent" as const,
    sender: { id: "macbook:coord-1", name: "Axo Coordinator", emoji: "🧭" },
  };

  const humanReq = queueRequestSchema.parse({
    op: "enqueue",
    hostId,
    sessionId,
    revision: 0,
    id: "11111111-1111-4111-8111-111111111111",
    text: "Check the logs next.",
    attachments: [],
  });
  const afterHuman = changeQueue({ revision: 0, items: [] }, humanReq);
  assert.ok(afterHuman);
  const [humanItem] = afterHuman.items;
  assert.ok(humanItem);
  assert.equal("origin" in humanItem, false);
  assert.equal(queueItemSchema.parse(humanItem).origin, undefined);

  const agentReq = queueRequestSchema.parse({
    op: "enqueue",
    hostId,
    sessionId,
    revision: 1,
    id: "22222222-2222-4222-8222-222222222222",
    text: "Please report test results.",
    attachments: [],
    origin,
  });
  const afterAgent = changeQueue(afterHuman, agentReq);
  assert.ok(afterAgent);
  const agentItem = afterAgent.items[1];
  assert.ok(agentItem);
  assert.deepEqual(agentItem.origin, origin);
  assert.deepEqual(queueItemSchema.parse(agentItem).origin, origin);

  // Editing, saving, and moving preserve origin cleanly.
  const editing = changeQueue(afterAgent, {
    op: "edit", hostId, sessionId, revision: 2, id: "22222222-2222-4222-8222-222222222222",
  });
  assert.ok(editing);
  const saved = changeQueue(editing, {
    op: "save", hostId, sessionId, revision: 3, id: "22222222-2222-4222-8222-222222222222",
    text: "Please report full test results.",
  });
  assert.ok(saved);
  assert.deepEqual(saved.items[1]?.origin, origin);

  // Invalid origin is rejected by queue schemas.
  assert.equal(
    queueRequestSchema.safeParse({
      op: "enqueue",
      hostId,
      sessionId,
      revision: 0,
      id: "33333333-3333-4333-8333-333333333333",
      text: "Invalid origin",
      attachments: [],
      origin: { kind: "unknown" },
    }).success,
    false,
  );
});
