import assert from "node:assert/strict";
import { test } from "node:test";
import { messageOriginSchema, sharedMessageSchema } from "../src/index.ts";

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
