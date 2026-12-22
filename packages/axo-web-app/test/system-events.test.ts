import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSystemEventMessage } from "../src/chat/system-events.ts";
import { ChatTranscript, type TranscriptRecord } from "../src/chat/transcript.ts";

function userRecord(cursor: number, text: string, extra: Record<string, unknown> = {}): TranscriptRecord {
  return {
    cursor,
    id: `u-${cursor}`,
    format: "pi/3",
    line: JSON.stringify({
      type: "message",
      id: `u-${cursor}`,
      message: {
        role: "user",
        timestamp: 1_735_000_000_000 + cursor * 1000,
        content: [{ type: "text", text }],
        ...extra,
      },
    }),
  };
}

test("parses SEP-3415 clankmail mcpfs event with payload.address + payload.count and unwraps [From a local program]", () => {
  const payload = [
    "[From a local program]",
    "",
    "[mcpfs event: upstream.event (clankmail)]",
    "id=evt_o-9f8e7d6c | sub=sub_evt_clank1 | cursor=seq:42 | label=clankmail inbox | eventType=mail.received | timestamp=2026-12-22T20:15:00.000Z",
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType: "mail.received",
      deliveryId: "evt_o-9f8e7d6c",
      payload: {
        address: "leo@clank.im",
        count: 1,
      },
    }, null, 2),
    "```",
  ].join("\n");

  const parsed = parseSystemEventMessage(payload);
  assert.ok(parsed, "should parse wrapped mcpfs event");
  assert.equal(parsed.kind, "mcpfs");
  assert.equal(parsed.icon, "mail");
  assert.equal(parsed.tone, "neutral");
  assert.equal(parsed.wrappedByLocalProgram, true);
  assert.equal(parsed.title, "clankmail · mail.received");
  assert.equal(parsed.detail, "leo@clank.im · 1 new");
  assert.equal(parsed.mcpfs?.server, "clankmail");
  assert.equal(parsed.mcpfs?.eventName, "upstream.event");
  assert.equal(parsed.mcpfs?.eventType, "mail.received");
  assert.equal(parsed.mcpfs?.eventId, "evt_o-9f8e7d6c");
  assert.equal(parsed.mcpfs?.subscriptionId, "sub_evt_clank1");
  assert.equal(parsed.mcpfs?.cursor, "seq:42");
  assert.equal(parsed.mcpfs?.label, "clankmail inbox");
  assert.equal(parsed.mcpfs?.timestamp, "2026-12-22T20:15:00.000Z");
  assert.ok(parsed.jsonText?.includes('"address": "leo@clank.im"'));
  assert.equal(parsed.rawText, payload);
});

test("parses mcpfs server.changed, from/subject mail events, generic key=val payloads, and truncated JSON without raw braces", () => {
  const synced = parseSystemEventMessage([
    "[mcpfs event: server.changed (linear)]",
    "id=evt_srv_1 | sub=sub_evt_2 | cursor=seq:43 | timestamp=2026-12-22T20:16:00.000Z",
    "```json",
    JSON.stringify({ name: "linear", payload: { effect: "synced" } }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(synced);
  assert.equal(synced.kind, "mcpfs");
  assert.equal(synced.icon, "apps");
  assert.equal(synced.title, "linear · server.changed");
  assert.equal(synced.detail, "synced");

  const mailSubject = parseSystemEventMessage([
    "[mcpfs event: upstream.event (clankmail)]",
    "id=evt_m_1 | sub=sub_evt_3 | cursor=seq:44 | eventType=message.received | uri=clankmail://inbox/msg_42 | timestamp=2026-12-22T20:17:00.000Z",
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType: "message.received",
      resourceUri: "clankmail://inbox/msg_42",
      from: "alice@clank.im",
      subject: "Build green",
    }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(mailSubject);
  assert.equal(mailSubject.icon, "mail");
  assert.equal(mailSubject.title, "clankmail · message.received");
  assert.equal(mailSubject.detail, "alice@clank.im · Build green");

  const generic = parseSystemEventMessage([
    "[mcpfs event: upstream.event (linear)]",
    "id=evt_lin_1 | sub=sub_evt_4 | cursor=seq:45 | timestamp=2026-12-22T20:18:00.000Z",
    "```json",
    JSON.stringify({
      server: "linear",
      type: "issue.created",
      payload: {
        identifier: "AXO-142",
        state: "Todo",
        priority: 2,
        nested: { ignored: true },
      },
    }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(generic);
  assert.equal(generic.icon, "bolt");
  assert.equal(generic.title, "linear · issue.created");
  assert.equal(generic.detail, "identifier=AXO-142 · state=Todo · priority=2");
  assert.ok(!generic.detail?.includes("{"), "summary never leaks raw JSON braces");

  const truncated = parseSystemEventMessage([
    "[mcpfs event: resource.changed (github)]",
    "id=evt_gh_1 | sub=sub_evt_5 | uri=github://leostera/axo/pull/99 | timestamp=2026-12-22T20:19:00.000Z",
    "```json",
    '{\n  "server": "github",\n  "body": "very long...\n... [truncated]',
    "```",
  ].join("\n"));
  assert.ok(truncated);
  assert.equal(truncated.kind, "mcpfs");
  assert.equal(truncated.icon, "apps");
  assert.equal(truncated.title, "github · resource.changed");
  assert.equal(truncated.detail, "github://leostera/axo/pull/99");
  assert.ok(truncated.jsonText?.includes("... [truncated]"));
});

test("parses Supervision completed, blocked, and failed signals (standalone and wrapped)", () => {
  const completed = parseSystemEventMessage([
    "[Supervision: completed] 🧪 API Tests (macbook:sess-123) — supervision sup_abc123",
    "Final message: All 42 tests passed.",
    'Use agents_history(agentId: "macbook:sess-123") if you need full output.',
  ].join("\n"));
  assert.ok(completed);
  assert.equal(completed.kind, "supervision");
  assert.equal(completed.icon, "eye");
  assert.equal(completed.tone, "success");
  assert.equal(completed.title, "🧪 API Tests · completed");
  assert.equal(completed.detail, "All 42 tests passed.");
  assert.equal(completed.supervision?.workerName, "🧪 API Tests");
  assert.equal(completed.supervision?.workerId, "macbook:sess-123");
  assert.equal(completed.supervision?.supervisionId, "sup_abc123");

  const blocked = parseSystemEventMessage([
    "[From a local program]",
    "",
    "[Supervision: blocked] 🚀 Deploy Worker (macbook:sess-456) — supervision sup_def456",
    "Waiting on confirmation (Deploy): Proceed with rollout? [elicitation elic_1]",
    'Use agents_get(agentId: "macbook:sess-456") or agents_history(agentId: "macbook:sess-456") to inspect.',
  ].join("\n"));
  assert.ok(blocked);
  assert.equal(blocked.kind, "supervision");
  assert.equal(blocked.wrappedByLocalProgram, true);
  assert.equal(blocked.tone, "warning");
  assert.equal(blocked.title, "🚀 Deploy Worker · blocked");
  assert.equal(blocked.detail, "Waiting on confirmation (Deploy): Proceed with rollout?");

  const failed = parseSystemEventMessage([
    "[Supervision: failed] 🔧 Error Watcher (macbook:sess-789) — supervision sup_ghi789",
    "Reason: Exit code 1",
    "Last output: TypeError: undefined is not a function",
    'Use agents_get(agentId: "macbook:sess-789") or agents_history(agentId: "macbook:sess-789") to inspect.',
  ].join("\n"));
  assert.ok(failed);
  assert.equal(failed.kind, "supervision");
  assert.equal(failed.tone, "error");
  assert.equal(failed.title, "🔧 Error Watcher · failed");
  assert.equal(failed.detail, "Exit code 1");
});

test("parses Timer wakeups and plain [From a local program] agent messages", () => {
  const timer = parseSystemEventMessage("[From a local program]\n\n[Timer: Check CI]\nInspect the latest workflow run.");
  assert.ok(timer);
  assert.equal(timer.kind, "timer");
  assert.equal(timer.icon, "history");
  assert.equal(timer.wrappedByLocalProgram, true);
  assert.equal(timer.title, "Timer · Check CI");
  assert.equal(timer.detail, "Inspect the latest workflow run.");

  const inlineTimer = parseSystemEventMessage("[Timer: 5m] Check deploy health");
  assert.ok(inlineTimer);
  assert.equal(inlineTimer.kind, "timer");
  assert.equal(inlineTimer.title, "Timer · 5m");
  assert.equal(inlineTimer.detail, "Check deploy health");

  const localProgram = parseSystemEventMessage("[From a local program]\n\n## Implement **Quiet Pills**\nPlease ship clean tests.");
  assert.ok(localProgram);
  assert.equal(localProgram.kind, "localProgram");
  assert.equal(localProgram.icon, "sessions");
  assert.equal(localProgram.wrappedByLocalProgram, true);
  assert.equal(localProgram.title, "Agent message");
  assert.equal(localProgram.detail, "Implement Quiet Pills");
  assert.ok(localProgram.bodyText.includes("Please ship clean tests."));
});

test("never misclassifies ordinary human messages and respects structured machine origin metadata", () => {
  const ordinary = [
    "",
    "   ",
    "Hey! Can you inspect the latest deploy?",
    "Why did I receive [mcpfs event: upstream.event (clankmail)] earlier?",
    "Explain how [Supervision: completed] signals work.",
    "Can we set a [Timer: 10m] reminder?",
    "What does [From a local program] mean in the transcript?",
    "[Note] Please review this PR before lunch.",
    "[mcpfs] show me connected servers",
    "[Supervision] list supervised workers",
    "[Timer] cancel all timers",
    "From a local program: hello there",
  ];
  for (const text of ordinary) {
    assert.equal(parseSystemEventMessage(text), null, `ordinary message should not match: ${JSON.stringify(text)}`);
    assert.equal(parseSystemEventMessage(text, { origin: "person" }), null);
    assert.equal(parseSystemEventMessage(text, { origin: "user" }), null);
  }

  // Structured machine origin metadata classifies even without a text prefix.
  const viaOrigin = parseSystemEventMessage("Scheduled health check fired", { origin: "timer" });
  assert.ok(viaOrigin);
  assert.equal(viaOrigin.kind, "timer");
  assert.equal(viaOrigin.title, "Timer");
  assert.equal(viaOrigin.detail, "Scheduled health check fired");

  // ChatTranscript preserves optional origin on recorded user messages.
  const transcript = new ChatTranscript();
  transcript.append([userRecord(1, "Health check fired", { origin: "timer" })]);
  assert.equal(transcript.messages[0]?.origin, "timer");
});
