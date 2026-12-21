import assert from "node:assert/strict";
import { test } from "node:test";
import { ELICITATION_LIMITS, elicitationSchema, type Elicitation, type ElicitationContent, type SessionStatus } from "@axo/protocol";
import { CloudElicitations, type CloudElicitationAnswer, type CloudElicitationDeps } from "../src/cloud-agent/elicitations";

const SESSION = "b0942968-1ae4-40c2-9a50-0e78a8e70b7f";
const OTHER = "85759811-429d-4dbd-ae8c-73ca4950d175";
const form = {
  type: "object",
  properties: {
    region: { type: "string", enum: ["eu", "us"] },
    label: { type: "string", minLength: 2, maxLength: 5 },
    count: { type: "integer", minimum: 1, maximum: 5 },
    ratio: { type: "number", minimum: 0, maximum: 1 },
    enabled: { type: "boolean" },
    tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", enum: ["a", "b", "c"] } },
    choice: { type: "string", oneOf: [{ const: "small", title: "Small" }, { const: "large", title: "Large" }] },
    colors: { type: "array", items: { anyOf: [{ const: "red" }, { const: "blue" }] } },
  },
  required: ["region", "label", "count", "enabled"],
};
const valid: ElicitationContent = { region: "eu", label: "home", count: 2, ratio: 0.5, enabled: false, tags: ["a", "b"], choice: "small", colors: ["red"] };

function fixture(overrides: Partial<CloudElicitationDeps> = {}) {
  const questions: Elicitation[] = [];
  const answers: CloudElicitationAnswer[] = [];
  const statuses: Array<{ sessionId: string; status: SessionStatus }> = [];
  const active = new Set([SESSION, OTHER]);
  const cloud = new CloudElicitations({
    publish(question) { assert.ok(elicitationSchema.safeParse(question).success); questions.push(question); return true; },
    settle(answer) { answers.push(answer); },
    status(sessionId, status) { statuses.push({ sessionId, status }); },
    active: sessionId => active.has(sessionId),
    ...overrides,
  });
  return { cloud, questions, answers, statuses, active };
}

test("confirmations publish the shared card and settle exactly once via host callbacks", async () => {
  const f = fixture();
  const result = f.cloud.create({ message: "Deploy this change?", title: "  Deploy  ", sessionId: SESSION, host: "Axo Cloud" }, SESSION);
  const question = f.questions[0]!;
  assert.equal(question.kind, "confirm");
  assert.equal(question.askedBy, "agent");
  assert.equal(question.title, "Deploy");
  assert.equal(question.sessionId, SESSION);
  assert.equal(question.expiresAt - question.createdAt, ELICITATION_LIMITS.timeoutMs);
  assert.deepEqual(f.statuses, [{ sessionId: SESSION, status: "needsAttention" }]);
  assert.equal(f.cloud.resolve({ elicitationId: question.id, action: "accept" }), true);
  assert.deepEqual(await result, { id: question.id, action: "accept" });
  assert.deepEqual(f.answers, [{ id: question.id, sessionId: SESSION, action: "accept" }]);
  assert.equal(f.cloud.resolve({ elicitationId: question.id, action: "decline" }), false);
  assert.equal(f.answers.length, 1);
  assert.deepEqual(f.statuses.at(-1), { sessionId: SESSION, status: "working" });
});

test("form answers must satisfy fields, enum choices, scalar/array types and limits without settling on failure", async () => {
  const f = fixture();
  const result = f.cloud.create({ message: "Configure?", mode: "form", requestedSchema: form }, SESSION);
  const question = f.questions[0]!;
  assert.equal(question.kind, "form");
  const invalid: unknown[] = [
    undefined, null, [], {}, { ...valid, extra: "not requested" }, { ...valid, region: "ap" },
    { ...valid, region: 3 }, { ...valid, label: "x" }, { ...valid, label: "longer" },
    { ...valid, count: 1.5 }, { ...valid, count: 0 }, { ...valid, count: 6 },
    { ...valid, enabled: "false" }, { ...valid, ratio: -1 }, { ...valid, ratio: 2 },
    { ...valid, ratio: NaN }, { ...valid, ratio: Infinity }, { ...valid, tags: [] },
    { ...valid, tags: ["a", "b", "c"] }, { ...valid, tags: ["a", "a"] },
    { ...valid, tags: ["d"] }, { ...valid, tags: [1] }, { ...valid, choice: "medium" },
    { ...valid, colors: ["green"] }, { ...valid, colors: ["blue", "blue"] },
  ];
  for (const content of invalid) {
    assert.equal(f.cloud.resolve({ elicitationId: question.id, action: "accept", content: content as ElicitationContent }), false);
    assert.equal(f.answers.length, 0);
    assert.equal(f.statuses.at(-1)?.status, "needsAttention");
  }
  assert.equal(f.cloud.resolve({ elicitationId: question.id, action: "accept", content: valid }), true);
  assert.deepEqual(await result, { id: question.id, action: "accept", content: valid });
  assert.deepEqual(f.answers, [{ id: question.id, sessionId: SESSION, action: "accept", content: valid }]);
});

test("forms enforce protocol content limits and requested string formats", async () => {
  const f = fixture();
  const result = f.cloud.create({ message: "Contact?", requestedSchema: {
    type: "object", properties: { email: { type: "string", format: "email" }, note: { type: "string" },
      tags: { type: "array", items: { enum: ["x"] } } }, required: ["email"],
  } }, SESSION);
  const id = f.questions[0]!.id;
  const invalid: ElicitationContent[] = [{ email: "not-an-email" }, { email: "person@example.org", note: "x".repeat(2001) },
    { email: "person@example.org", tags: Array(65).fill("x") }];
  for (const content of invalid) {
    assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept", content }), false);
  }
  const content = { email: "person@example.org", note: "x".repeat(2000), tags: ["x"] };
  assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept", content }), true);
  assert.deepEqual((await result).content, content);
});

test("decline does not require form content; confirmation and URL answers never carry content", async () => {
  const f = fixture();
  const formResult = f.cloud.create({ message: "Configure?", requestedSchema: form }, SESSION);
  const confirmResult = f.cloud.create({ message: "Continue?", mode: "form" }, SESSION);
  const urlResult = f.cloud.create({ message: "Sign in", mode: "url", url: "https://example.org/signin" }, SESSION);
  const [a, b, c] = f.questions;
  assert.equal(b!.kind, "confirm"); // The existing MCP form mode without a schema is a confirmation.
  assert.deepEqual(c!.url, { url: "https://example.org/signin" });
  for (const question of [a!, b!, c!])
    assert.equal(f.cloud.resolve({ elicitationId: question.id, action: "decline", content: {} }), false);
  assert.equal(f.cloud.resolve({ elicitationId: b!.id, action: "accept", content: {} }), false);
  assert.equal(f.cloud.resolve({ elicitationId: c!.id, action: "accept", content: {} }), false);
  assert.equal(f.cloud.resolve({ elicitationId: a!.id, action: "decline" }), true);
  assert.equal(f.cloud.resolve({ elicitationId: b!.id, action: "decline" }), true);
  assert.equal(f.cloud.resolve({ elicitationId: c!.id, action: "accept" }), true);
  assert.deepEqual((await Promise.all([formResult, confirmResult, urlResult])).map(value => value.action), ["decline", "decline", "accept"]);
});

test("timeout cancels once, removes its abort listener, and rejects late answers", async ctx => {
  ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const f = fixture();
  const controller = new AbortController();
  const removed = ctx.mock.method(controller.signal, "removeEventListener");
  const result = f.cloud.create({ message: "Continue?", timeoutMs: 1_000 }, SESSION, controller.signal);
  const id = f.questions[0]!.id;
  ctx.mock.timers.tick(999);
  assert.equal(f.answers.length, 0);
  ctx.mock.timers.tick(1);
  assert.deepEqual(await result, { id, action: "cancel" });
  assert.equal(removed.mock.callCount(), 1);
  controller.abort();
  assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept" }), false);
  ctx.mock.timers.tick(300_000);
  assert.equal(f.answers.length, 1);
});

test("wall-clock expiry wins even before a scheduled timer can run", async ctx => {
  ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const f = fixture();
  const result = f.cloud.create({ message: "Continue?", timeoutMs: 1_000 }, SESSION);
  const id = f.questions[0]!.id;
  ctx.mock.timers.setTime(11_000);
  assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept" }), false);
  assert.deepEqual(await result, { id, action: "cancel" });
});

test("abort is scoped to its question and timeoutMs=0 has no timer or reusable approval", async ctx => {
  ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const f = fixture();
  const first = new AbortController();
  const second = new AbortController();
  const a = f.cloud.create({ message: "First?", timeoutMs: 0 }, SESSION, first.signal);
  const b = f.cloud.create({ message: "Second?", timeoutMs: 0 }, SESSION, second.signal);
  assert.equal(f.questions[0]!.expiresAt, Number.MAX_SAFE_INTEGER);
  ctx.mock.timers.tick(86_400_000);
  assert.equal(f.answers.length, 0);
  first.abort();
  assert.equal((await a).action, "cancel");
  assert.equal(f.statuses.at(-1)?.status, "needsAttention");
  assert.equal(f.cloud.resolve({ elicitationId: f.questions[0]!.id, action: "accept" }), false);
  assert.equal(f.cloud.resolve({ elicitationId: f.questions[1]!.id, action: "accept" }), true);
  assert.equal((await b).action, "accept");
  second.abort();
  assert.equal(f.answers.length, 2);
});

test("pre-aborted requests do not publish a question or phantom settlement", async () => {
  const f = fixture();
  const result = await f.cloud.create({ message: "Continue?" }, SESSION, AbortSignal.abort());
  assert.equal(result.action, "cancel");
  assert.deepEqual(f.questions, []);
  assert.deepEqual(f.answers, []);
  assert.deepEqual(f.statuses, []);
});

test("concurrent OTP and approval questions preserve per-session attention and session cancellation", async () => {
  const f = fixture();
  const otp = f.cloud.create({ message: "Enter the one-time code", requestedSchema: {
    type: "object", properties: { otp: { type: "string", minLength: 6, maxLength: 6 } }, required: ["otp"],
  } }, SESSION);
  const approval = f.cloud.create({ message: "Approve?" }, SESSION);
  const other = f.cloud.create({ message: "Other session?" }, OTHER);
  const [a, b, c] = f.questions;
  assert.equal(f.cloud.resolve({ elicitationId: a!.id, action: "accept", content: { otp: "123456" } }), true);
  assert.deepEqual((await otp).content, { otp: "123456" });
  assert.equal(f.statuses.at(-1)?.status, "needsAttention");
  assert.deepEqual(f.answers[0], { id: a!.id, sessionId: SESSION, action: "accept", content: { otp: "123456" } });
  // The host callback receives content; existing ElicitationHistory alone owns OTP redaction.
  f.active.delete(SESSION);
  f.cloud.cancelSession(SESSION);
  assert.equal((await approval).action, "cancel");
  assert.deepEqual(f.statuses.at(-1), { sessionId: SESSION, status: "ready" });
  assert.equal(f.answers.some(answer => answer.id === c!.id), false);
  assert.equal(f.cloud.resolve({ elicitationId: b!.id, action: "accept" }), false);
  assert.equal(f.cloud.resolve({ elicitationId: c!.id, action: "decline" }), true);
  assert.equal((await other).action, "decline");
});

test("fresh runtimes never restore answers; graceful shutdown cancels all live questions", async () => {
  const old = fixture();
  const result = old.cloud.create({ message: "Original scope", timeoutMs: 0 }, SESSION);
  const replacement = fixture();
  const next = replacement.cloud.create({ message: "New scope", timeoutMs: 0 }, SESSION);
  const id = old.questions[0]!.id;
  assert.equal(replacement.cloud.resolve({ elicitationId: id, action: "accept" }), false);
  assert.notEqual(replacement.questions[0]!.id, id);
  old.cloud.cancelAll();
  replacement.cloud.cancelAll();
  assert.equal((await result).action, "cancel");
  assert.equal((await next).action, "cancel");
  assert.equal(old.cloud.resolve({ elicitationId: id, action: "accept" }), false);
});

test("malformed MCP arguments reject before publication, including sealed input and authority spoofing", async () => {
  const f = fixture();
  const invalid: Record<string, unknown>[] = [
    {}, { message: "" }, { message: "  " }, { message: 2 }, { message: "x".repeat(1001) },
    { message: "?", title: "x".repeat(61) }, { message: "?", title: "line\nbreak" }, { message: "?", title: " " },
    { message: "?", mode: "confirm" }, { message: "?", mode: "input" }, { message: "?", mode: "url" },
    { message: "?", mode: "form", url: "https://example.org" },
    { message: "?", url: "https://example.org", requestedSchema: form },
    ...["http://example.org", "https://user:pass@example.org", "https://example.org/a b", "javascript:alert(1)"].map(url => ({ message: "?", url })),
    ...[-1, 1, 999, 1_000.5, 300_001, "1000", null, Infinity].map(timeoutMs => ({ message: "?", timeoutMs })),
    { message: "?", requestedSchema: {} }, { message: "?", requestedSchema: { type: "object", properties: {} } },
    { message: "?", requestedSchema: { type: "object", properties: { nested: { type: "object" } } } },
    { message: "?", requestedSchema: { type: "object", properties: { x: { type: "string" } }, required: ["missing"] } },
    { message: "?", askedBy: "computerUse" }, { message: "?", input: {} }, { message: "?", sealed: {} },
    { message: "?", sessionId: OTHER }, { message: "?", sessionId: "not-a-session" }, { message: "?", unknown: true },
  ];
  for (const args of invalid) await assert.rejects(f.cloud.create(args, SESSION), error => error instanceof Error, JSON.stringify(args));
  await assert.rejects(f.cloud.create({ message: "?" }, "not-a-session"));
  assert.deepEqual(f.questions, []);
  assert.deepEqual(f.answers, []);
});

test("malformed/unknown/agent cancellation replies never settle", async () => {
  const f = fixture();
  const result = f.cloud.create({ message: "?" }, SESSION);
  const id = f.questions[0]!.id;
  for (const reply of [null, {}, { elicitationId: id, action: "cancel" }, { elicitationId: id, action: "yes" },
    { elicitationId: id, action: "accept", sealed: {} }, { elicitationId: id, action: "accept", sessionId: OTHER },
    { elicitationId: "not-an-id", action: "accept" }, { elicitationId: crypto.randomUUID(), action: "accept" }]) {
    assert.equal(f.cloud.resolve(reply as Parameters<CloudElicitations["resolve"]>[0]), false);
  }
  assert.deepEqual(f.answers, []);
  f.cloud.cancelAll();
  await result;
});

test("publish refusal/throw leaves no waiter, timer, status or phantom answer", async ctx => {
  ctx.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const throws of [false, true]) {
    let id = "";
    const f = fixture({ publish(question) { id = question.id; if (throws) throw new Error("publish failed"); return false; } });
    const controller = new AbortController();
    const removed = ctx.mock.method(controller.signal, "removeEventListener");
    await assert.rejects(f.cloud.create({ message: "?" }, SESSION, controller.signal), /publish failed|Host refused/);
    assert.equal(removed.mock.callCount(), 1);
    controller.abort();
    ctx.mock.timers.tick(300_000);
    assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept" }), false);
    assert.deepEqual(f.answers, []);
    assert.deepEqual(f.statuses, []);
  }
});

test("host capacity is bounded and released after cancellation", async () => {
  const f = fixture();
  const pending = Array.from({ length: ELICITATION_LIMITS.pendingPerHost }, () => f.cloud.create({ message: "?", timeoutMs: 0 }, SESSION));
  await assert.rejects(f.cloud.create({ message: "Overflow" }, SESSION), /Too many pending/);
  f.cloud.cancelAll();
  await Promise.all(pending);
  const next = f.cloud.create({ message: "Capacity restored", timeoutMs: 0 }, SESSION);
  f.cloud.cancelAll();
  assert.equal((await next).action, "cancel");
});

test("publisher mutations cannot change requested validation scope and reply mutations cannot change results", async () => {
  let id = "";
  const f = fixture({
    publish(question) {
      id = question.id;
      question.form!.requestedSchema.properties.region = { type: "string" };
      return true;
    },
    settle(answer) { if (answer.content) answer.content.region = "host-mutated"; },
  });
  const result = f.cloud.create({ message: "?", requestedSchema: form }, SESSION);
  assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept", content: { ...valid, region: "no" } }), false);
  const content = structuredClone(valid);
  assert.equal(f.cloud.resolve({ elicitationId: id, action: "accept", content }), true);
  content.region = "caller-mutated";
  assert.deepEqual((await result).content, valid);
});

test("duplicate reentrant human replies cannot settle again during the host callback", async () => {
  let cloud: CloudElicitations;
  let replies = 0;
  const f = fixture({ settle(answer) {
    replies++;
    assert.equal(cloud.resolve({ elicitationId: answer.id, action: "accept" }), false);
  } });
  cloud = f.cloud;
  const result = cloud.create({ message: "?" }, SESSION);
  assert.equal(cloud.resolve({ elicitationId: f.questions[0]!.id, action: "accept" }), true);
  assert.equal((await result).action, "accept");
  assert.equal(replies, 1);
});
