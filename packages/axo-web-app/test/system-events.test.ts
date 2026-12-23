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

test("parses Clankmail mail.received (1, plural, unspecified, from+subject) and mail.held with lively copy", () => {
  const singlePayload = [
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

  const single = parseSystemEventMessage(singlePayload);
  assert.ok(single, "should parse wrapped Clankmail event");
  assert.equal(single.kind, "mcpfs");
  assert.equal(single.category, "mail");
  assert.equal(single.icon, "mail");
  assert.equal(single.tone, "neutral");
  assert.equal(single.wrappedByLocalProgram, true);
  assert.equal(single.title, "Clankmail: You got mail!");
  assert.equal(single.detail, "leo@clank.im");
  assert.equal(single.mcpfs?.server, "clankmail");
  assert.equal(single.mcpfs?.eventName, "upstream.event");
  assert.equal(single.mcpfs?.eventType, "mail.received");
  assert.equal(single.mcpfs?.eventId, "evt_o-9f8e7d6c");
  assert.equal(single.mcpfs?.subscriptionId, "sub_evt_clank1");
  assert.equal(single.mcpfs?.cursor, "seq:42");
  assert.equal(single.mcpfs?.label, "clankmail inbox");
  assert.equal(single.mcpfs?.timestamp, "2026-12-22T20:15:00.000Z");
  assert.ok(single.jsonText?.includes('"address": "leo@clank.im"'));
  assert.equal(single.rawText, singlePayload);

  const plural = parseSystemEventMessage([
    "[mcpfs event: upstream.event (clankmail)]",
    "id=evt_o-2 | sub=sub_evt_clank1 | eventType=mail.received",
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType: "mail.received",
      payload: { address: "leo@clank.im", count: 3 },
    }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(plural);
  assert.equal(plural.category, "mail");
  assert.equal(plural.title, "Clankmail: You got 3 new emails!");
  assert.equal(plural.detail, "leo@clank.im");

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
  assert.equal(mailSubject.category, "mail");
  assert.equal(mailSubject.icon, "mail");
  assert.equal(mailSubject.title, "Clankmail: You got mail!");
  assert.equal(mailSubject.detail, "alice@clank.im · Build green");

  const held = parseSystemEventMessage([
    "[mcpfs event: upstream.event (clankmail)]",
    "id=evt_held_1 | sub=sub_evt_3 | eventType=mail.held",
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType: "mail.held",
      payload: { address: "leo@clank.im" },
    }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(held);
  assert.equal(held.category, "mail");
  assert.equal(held.icon, "mail");
  assert.equal(held.tone, "warning");
  assert.equal(held.title, "Clankmail: Mail waiting for approval");
  assert.equal(held.detail, "leo@clank.im");
});

test("parses mcpfs core events (server.changed, resource.changed, workspace.changed, elicitation) and humanized upstream events", () => {
  const synced = parseSystemEventMessage([
    "[mcpfs event: server.changed (linear)]",
    "id=evt_srv_1 | sub=sub_evt_2 | cursor=seq:43 | timestamp=2026-12-22T20:16:00.000Z",
    "```json",
    JSON.stringify({ name: "linear", payload: { effect: "synced" } }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(synced);
  assert.equal(synced.kind, "mcpfs");
  assert.equal(synced.category, "mcp");
  assert.equal(synced.icon, "apps");
  assert.equal(synced.title, "mcpfs: Tools synced");
  assert.equal(synced.detail, "Linear");

  const serversUpdated = parseSystemEventMessage([
    "[mcpfs event: server.changed (github)]",
    "id=evt_srv_2 | sub=sub_evt_2",
    "```json",
    JSON.stringify({ name: "github", payload: { effect: "added" } }, null, 2),
    "```",
  ].join("\n"));
  assert.ok(serversUpdated);
  assert.equal(serversUpdated.title, "mcpfs: Servers updated");
  assert.equal(serversUpdated.detail, "GitHub · added");

  const workspace = parseSystemEventMessage([
    "[mcpfs event: workspace.changed]",
    "id=evt_ws_1 | sub=sub_evt_2 | label=release-prep",
  ].join("\n"));
  assert.ok(workspace);
  assert.equal(workspace.category, "mcp");
  assert.equal(workspace.icon, "apps");
  assert.equal(workspace.title, "mcpfs: Workspace updated");
  assert.equal(workspace.detail, "release-prep");

  const elicReq = parseSystemEventMessage([
    "[mcpfs event: elicitation.requested (linear)]",
    "id=evt_el_1 | sub=sub_evt_2 | label=Confirm archive",
  ].join("\n"));
  assert.ok(elicReq);
  assert.equal(elicReq.category, "mcp");
  assert.equal(elicReq.icon, "question");
  assert.equal(elicReq.tone, "warning");
  assert.equal(elicReq.title, "Linear: Approval requested");
  assert.equal(elicReq.detail, "Confirm archive");

  const elicRes = parseSystemEventMessage([
    "[mcpfs event: elicitation.resolved (linear)]",
    "id=evt_el_2 | sub=sub_evt_2 | label=Approved by Leo",
  ].join("\n"));
  assert.ok(elicRes);
  assert.equal(elicRes.category, "mcp");
  assert.equal(elicRes.icon, "check");
  assert.equal(elicRes.tone, "success");
  assert.equal(elicRes.title, "Linear: Approval resolved");
  assert.equal(elicRes.detail, "Approved by Leo");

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
  assert.equal(generic.category, "mcp");
  assert.equal(generic.icon, "bolt");
  assert.equal(generic.title, "Linear: Issue created");
  assert.equal(generic.detail, "identifier=AXO-142 · state=Todo · priority=2");
  assert.ok(!generic.detail?.includes("{"), "summary never leaks raw JSON braces");

  const snakeEvent = parseSystemEventMessage([
    "[mcpfs event: upstream.event (sentry)]",
    "id=evt_sen_1 | sub=sub_evt_6 | eventType=foo.bar_baz",
  ].join("\n"));
  assert.ok(snakeEvent);
  assert.equal(snakeEvent.title, "Sentry: Foo bar baz");

  const truncated = parseSystemEventMessage([
    "[mcpfs event: resource.changed (github)]",
    "id=evt_gh_1 | sub=sub_evt_5 | uri=github://leostera/axo/pull/99 | timestamp=2026-12-22T20:19:00.000Z",
    "```json",
    '{\n  "server": "github",\n  "body": "very long...\n... [truncated]',
    "```",
  ].join("\n"));
  assert.ok(truncated);
  assert.equal(truncated.kind, "mcpfs");
  assert.equal(truncated.category, "mcp");
  assert.equal(truncated.icon, "apps");
  assert.equal(truncated.title, "GitHub: Resource updated");
  assert.equal(truncated.detail, "github://leostera/axo/pull/99");
  assert.ok(truncated.jsonText?.includes("... [truncated]"));
});

test("parses Supervision completed, blocked, and failed signals with expressive status icons and copy", () => {
  const completed = parseSystemEventMessage([
    "[Supervision: completed] 🧪 API Tests (macbook:sess-123) — supervision sup_abc123",
    "Final message: All 42 tests passed.",
    'Use agents_history(agentId: "macbook:sess-123") if you need full output.',
  ].join("\n"));
  assert.ok(completed);
  assert.equal(completed.kind, "supervision");
  assert.equal(completed.category, "supervision");
  assert.equal(completed.icon, "check");
  assert.equal(completed.tone, "success");
  assert.equal(completed.title, "🧪 API Tests finished");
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
  assert.equal(blocked.category, "supervision");
  assert.equal(blocked.wrappedByLocalProgram, true);
  assert.equal(blocked.icon, "warning");
  assert.equal(blocked.tone, "warning");
  assert.equal(blocked.title, "🚀 Deploy Worker needs input");
  assert.equal(blocked.detail, "Waiting on confirmation (Deploy): Proceed with rollout?");

  const failed = parseSystemEventMessage([
    "[Supervision: failed] 🔧 Error Watcher (macbook:sess-789) — supervision sup_ghi789",
    "Reason: Exit code 1",
    "Last output: TypeError: undefined is not a function",
    'Use agents_get(agentId: "macbook:sess-789") or agents_history(agentId: "macbook:sess-789") to inspect.',
  ].join("\n"));
  assert.ok(failed);
  assert.equal(failed.kind, "supervision");
  assert.equal(failed.category, "supervision");
  assert.equal(failed.icon, "close");
  assert.equal(failed.tone, "error");
  assert.equal(failed.title, "🔧 Error Watcher failed");
  assert.equal(failed.detail, "Exit code 1");
});

test("parses Timer wakeups and agent-to-agent messages with smart sender extraction and safe fallbacks", () => {
  const timer = parseSystemEventMessage("[From a local program]\n\n[Timer: Check CI]\nInspect the latest workflow run.");
  assert.ok(timer);
  assert.equal(timer.kind, "timer");
  assert.equal(timer.category, "timer");
  assert.equal(timer.icon, "clock");
  assert.equal(timer.wrappedByLocalProgram, true);
  assert.equal(timer.title, "Timer: Check CI");
  assert.equal(timer.detail, "Inspect the latest workflow run.");

  const inlineTimer = parseSystemEventMessage("[Timer: 5m] Check deploy health");
  assert.ok(inlineTimer);
  assert.equal(inlineTimer.kind, "timer");
  assert.equal(inlineTimer.category, "timer");
  assert.equal(inlineTimer.icon, "clock");
  assert.equal(inlineTimer.title, "Timer: 5m");
  assert.equal(inlineTimer.detail, "Check deploy health");

  // 1. Inner `[From <Name> (<id>)]` header inside `[From a local program]`.
  const bracketSender = parseSystemEventMessage(
    "[From a local program]\n\n[From mcpfs Coordinator (958775a4)]\nPlease verify the new event badges.",
  );
  assert.ok(bracketSender);
  assert.equal(bracketSender.kind, "localProgram");
  assert.equal(bracketSender.category, "agent");
  assert.equal(bracketSender.icon, "arrowLeft");
  assert.equal(bracketSender.title, "Message from mcpfs Coordinator");
  assert.equal(bracketSender.detail, "Please verify the new event badges.");
  assert.equal(bracketSender.agent?.senderName, "mcpfs Coordinator");
  assert.equal(bracketSender.agent?.senderId, "958775a4");

  // 2. Conversational self-introduction inside `[From a local program]`.
  const introSender = parseSystemEventMessage(
    "[From a local program]\n\nHey Leo! Clankmail Coordinator (c1a2b3d4) here — inbox is clear.",
  );
  assert.ok(introSender);
  assert.equal(introSender.category, "agent");
  assert.equal(introSender.icon, "arrowLeft");
  assert.equal(introSender.title, "Message from Clankmail Coordinator");
  assert.equal(introSender.agent?.senderName, "Clankmail Coordinator");
  assert.equal(introSender.agent?.senderId, "c1a2b3d4");

  // 3. Conversational self-introduction without ID (`Ask Axo here`).
  const askAxoIntro = parseSystemEventMessage(
    "[From a local program]\n\nHey! Ask Axo here — quick status check.",
  );
  assert.ok(askAxoIntro);
  assert.equal(askAxoIntro.title, "Message from Ask Axo");

  // 4. Native daemon `[From Axo Session <id> "<Name>"]` prefix.
  const axoSession = parseSystemEventMessage(
    '[From Axo Session sess-42 "🧭 Release Bot"]\n\nAll checks passed on main.',
  );
  assert.ok(axoSession);
  assert.equal(axoSession.category, "agent");
  assert.equal(axoSession.icon, "arrowLeft");
  assert.equal(axoSession.title, "Message from 🧭 Release Bot");
  assert.equal(axoSession.detail, "All checks passed on main.");
  assert.equal(axoSession.agent?.senderName, "🧭 Release Bot");
  assert.equal(axoSession.agent?.senderId, "sess-42");

  // 5. Explicit `[From agent: <emoji> <Name>]` header.
  const explicitAgent = parseSystemEventMessage(
    "[From a local program]\n\n[From agent: 🤖 Ask Axo]\nCan you check the latest build?",
  );
  assert.ok(explicitAgent);
  assert.equal(explicitAgent.category, "agent");
  assert.equal(explicitAgent.icon, "arrowLeft");
  assert.equal(explicitAgent.title, "Message from 🤖 Ask Axo");
  assert.equal(explicitAgent.detail, "Can you check the latest build?");

  // 6. Anonymous agent message falls back cleanly without false positive on "here".
  const anonymous = parseSystemEventMessage(
    "[From a local program]\n\n## Implement **Alive Badges**\nPlease look here for the diff.",
  );
  assert.ok(anonymous);
  assert.equal(anonymous.kind, "localProgram");
  assert.equal(anonymous.category, "agent");
  assert.equal(anonymous.icon, "arrowLeft");
  assert.equal(anonymous.wrappedByLocalProgram, true);
  assert.equal(anonymous.title, "Message from another agent");
  assert.equal(anonymous.detail, "Implement Alive Badges");
  assert.ok(anonymous.bodyText.includes("Please look here for the diff."));

  const falsePositiveCheck = parseSystemEventMessage(
    "[From a local program]\n\nPlease check here for the logs.",
  );
  assert.ok(falsePositiveCheck);
  assert.equal(falsePositiveCheck.title, "Message from another agent");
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
    "[From my laptop] quick note for later",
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
  assert.equal(viaOrigin.category, "timer");
  assert.equal(viaOrigin.icon, "clock");
  assert.equal(viaOrigin.title, "Timer");
  assert.equal(viaOrigin.detail, "Scheduled health check fired");

  // ChatTranscript preserves optional origin on recorded user messages.
  const transcript = new ChatTranscript();
  transcript.append([userRecord(1, "Health check fired", { origin: "timer" })]);
  assert.equal(transcript.messages[0]?.origin, "timer");
});

test("RFD0106: prefers server-provided _meta['io.modelcontextprotocol/display'] for arbitrary MCP servers with safe URL/icon/tone/escaping", () => {
  // 1. Arbitrary unknown server ("stripe") with emoji icon, success tone, detail, and https URL.
  const stripePrompt = [
    "[mcpfs event: upstream.event (stripe)]",
    "id=evt_str_1 | sub=sub_evt_s1 | cursor=seq:101 | eventType=payment_intent.succeeded | displayTitle=Payment succeeded | displayDetail=$42.00 · acme@example.com | displayTone=success | displayIcon=💳 | displayUrl=https://dashboard.stripe.com/payments/pi_123 | timestamp=2026-12-23T01:00:00.000Z",
    "```json",
    JSON.stringify({ server: "stripe", eventType: "payment_intent.succeeded", amount: 4200 }, null, 2),
    "```",
  ].join("\n");
  const stripe = parseSystemEventMessage(stripePrompt);
  assert.ok(stripe);
  assert.equal(stripe.kind, "mcpfs");
  assert.equal(stripe.category, "mcp");
  assert.equal(stripe.tone, "success");
  assert.equal(stripe.iconEmoji, "💳");
  assert.equal(stripe.title, "Stripe: Payment succeeded");
  assert.equal(stripe.detail, "$42.00 · acme@example.com");
  assert.equal(stripe.url, "https://dashboard.stripe.com/payments/pi_123");
  assert.equal(stripe.mcpfs?.display?.tone, "success");
  assert.ok(stripe.jsonText?.includes('"amount": 4200'));

  // 2. Server title that already starts with the server name is NOT double-prefixed; danger maps to error tone; semantic icon maps cleanly.
  const linearPrompt = [
    "[mcpfs event: upstream.event (linear)]",
    "id=evt_lin_2 | sub=sub_evt_l1 | displayTitle=Linear: Production incident opened | displayDetail=AXO-911 | displayTone=danger | displayIcon=warning | displayUrl=https://linear.app/axo/issue/AXO-911 | timestamp=2026-12-23T01:02:00.000Z",
    "```json",
    JSON.stringify({ server: "linear", key: "AXO-911" }),
    "```",
  ].join("\n");
  const linear = parseSystemEventMessage(linearPrompt);
  assert.ok(linear);
  assert.equal(linear.title, "Linear: Production incident opened");
  assert.equal(linear.detail, "AXO-911");
  assert.equal(linear.tone, "error");
  assert.equal(linear.icon, "warning");
  assert.equal(linear.iconEmoji, null);
  assert.equal(linear.url, "https://linear.app/axo/issue/AXO-911");
  assert.equal(linear.mcpfs?.display?.tone, "danger");

  // 3. `tone: "info"` + semantic icon `"message"` -> `"chat"` + escaped `%7C` / `%25` decoding + unsafe URL dropped.
  const infoPrompt = [
    "[mcpfs event: upstream.event (pagerduty)]",
    "id=evt_pd_1 | sub=sub_evt_p1 | displayTitle=100%25 ack %7C Primary on-call | displayTone=info | displayIcon=message | displayUrl=javascript:alert(1) | timestamp=2026-12-23T01:03:00.000Z",
    "```json",
    "{}",
    "```",
  ].join("\n");
  const info = parseSystemEventMessage(infoPrompt);
  assert.ok(info);
  assert.equal(info.title, "Pagerduty: 100% ack | Primary on-call");
  assert.equal(info.detail, null);
  assert.equal(info.tone, "info");
  assert.equal(info.icon, "chat");
  assert.equal(info.url, null, "javascript: URL must be rejected");

  // 4. Server display metadata with `icon: "mail"` classifies as mail category even for arbitrary mail servers.
  const mailDisplay = parseSystemEventMessage([
    "[mcpfs event: upstream.event (fastmail)]",
    "id=evt_fm_1 | sub=sub_evt_f1 | displayTitle=New reply from Alice | displayDetail=alice@example.com | displayIcon=mail | timestamp=2026-12-23T01:04:00.000Z",
    "```json",
    "{}",
    "```",
  ].join("\n"));
  assert.ok(mailDisplay);
  assert.equal(mailDisplay.category, "mail");
  assert.equal(mailDisplay.icon, "mail");
  assert.equal(mailDisplay.title, "Fastmail: New reply from Alice");
});

test("RFD0106: parses canonical [From agent: <emoji> <name> (<id>)] headers with emoji and long fleet IDs", () => {
  const fullId = "axo_cloud:550e8400-e29b-41d4-a716-446655440000";
  const withAll = parseSystemEventMessage(
    `[From a local program]\n\n[From agent: 🦊 Ask Axo (${fullId})]\n\nPlease inspect the Stripe payment event.`,
  );
  assert.ok(withAll);
  assert.equal(withAll.kind, "localProgram");
  assert.equal(withAll.category, "agent");
  assert.equal(withAll.icon, "arrowLeft");
  assert.equal(withAll.title, "Message from 🦊 Ask Axo");
  assert.equal(withAll.detail, "Please inspect the Stripe payment event.");
  assert.equal(withAll.agent?.senderEmoji, "🦊");
  assert.equal(withAll.agent?.senderName, "Ask Axo");
  assert.equal(withAll.agent?.senderId, fullId);
  assert.deepEqual(withAll.metadata, [
    { label: "From", value: "🦊 Ask Axo" },
    { label: "Agent ID", value: fullId, mono: true },
  ]);

  const idOnly = parseSystemEventMessage(
    `[From agent: ${fullId}]\n\nPing from cloud.`,
  );
  assert.ok(idOnly);
  assert.equal(idOnly.title, `Message from ${fullId}`);
  assert.equal(idOnly.agent?.senderId, fullId);
  assert.equal(idOnly.agent?.senderEmoji, null);

  const nameOnly = parseSystemEventMessage(
    "[From agent: Release Coordinator]\n\nDeploy is live.",
  );
  assert.ok(nameOnly);
  assert.equal(nameOnly.title, "Message from Release Coordinator");
  assert.equal(nameOnly.agent?.senderName, "Release Coordinator");
  assert.equal(nameOnly.agent?.senderEmoji, null);
  assert.equal(nameOnly.agent?.senderId, null);
});

test("first-class structured axoOrigin renders all badge kinds with zero regex parsing and flows through ChatTranscript", () => {
  const fullId = "axo_cloud:550e8400-e29b-41d4-a716-446655440000";
  const recordWithOrigin = (cursor: number, text: string, axoOrigin?: Record<string, unknown>): TranscriptRecord => ({
    cursor,
    id: `o-${cursor}`,
    format: "pi/3",
    line: JSON.stringify({
      type: "message",
      id: `o-${cursor}`,
      ...(axoOrigin ? { axoOrigin } : {}),
      message: {
        role: "user",
        timestamp: 1_735_000_100_000 + cursor * 1000,
        content: [{ type: "text", text }],
      },
    }),
  });

  const transcript = new ChatTranscript();
  transcript.append([
    recordWithOrigin(1, "Acknowledged — Clankmail Coordinator standing by.", { kind: "agent" }),
    recordWithOrigin(2, "Please inspect the Stripe payment event.", {
      kind: "agent",
      sender: { id: fullId, name: "Ask Axo", emoji: "🦊" },
    }),
    recordWithOrigin(3, "[mcpfs event: upstream.event (stripe)]\nid=evt_1 | cursor=seq:42", {
      kind: "mcpfs_event",
      server: "stripe",
      eventName: "upstream.event",
      eventType: "payment_intent.succeeded",
      eventId: "evt_1",
      cursor: "seq:42",
      display: {
        title: "Payment succeeded",
        detail: "$42.00 · acme@example.com",
        tone: "success",
        icon: "💳",
        url: "https://dashboard.stripe.com/payments/pi_1",
      },
      payload: { amount: 4200, currency: "usd" },
    }),
    recordWithOrigin(4, "[mcpfs event: upstream.event (clankmail)]\nid=evt_2", {
      kind: "mcpfs_event",
      server: "clankmail",
      eventName: "upstream.event",
      eventType: "mail.received",
      eventId: "evt_2",
      payload: { address: "leo@clank.im", count: 1 },
    }),
    recordWithOrigin(5, "Final message: All 42 tests passed.", {
      kind: "supervision",
      event: "completed",
      workerId: "axo_cloud:worker-1",
      workerName: "API Tests",
      workerEmoji: "🧪",
      supervisionId: "sup_abc",
      reason: "All 42 tests passed.",
    }),
    recordWithOrigin(6, "Verify deploy health now.", {
      kind: "timer",
      timerId: "tmr_1",
      label: "Check CI",
    }),
    recordWithOrigin(7, "Ordinary human message with no axoOrigin."),
  ]);

  assert.equal(transcript.messages.length, 7);

  // 1. Anonymous agent prompt (clean prose, no `[From agent]` prefix hack) -> agent badge, never blue bubble.
  const anon = parseSystemEventMessage(transcript.messages[0]!.text, {
    structuredOrigin: transcript.messages[0]!.structuredOrigin,
  });
  assert.ok(anon);
  assert.equal(anon.category, "agent");
  assert.equal(anon.icon, "arrowLeft");
  assert.equal(anon.title, "Message from another agent");
  assert.equal(anon.detail, "Acknowledged — Clankmail Coordinator standing by.");
  assert.equal(anon.bodyText, "Acknowledged — Clankmail Coordinator standing by.");

  // 2. Attributed agent prompt -> sender emoji + name + Agent ID metadata directly from `axoOrigin`.
  const attributed = parseSystemEventMessage(transcript.messages[1]!.text, {
    structuredOrigin: transcript.messages[1]!.structuredOrigin,
  });
  assert.ok(attributed);
  assert.equal(attributed.category, "agent");
  assert.equal(attributed.title, "Message from 🦊 Ask Axo");
  assert.equal(attributed.detail, "Please inspect the Stripe payment event.");
  assert.equal(attributed.agent?.senderId, fullId);
  assert.equal(attributed.agent?.senderEmoji, "🦊");

  // 3. Structured `mcpfs_event` with `display` -> Stripe badge + emoji + https link + JSON payload.
  const stripe = parseSystemEventMessage(transcript.messages[2]!.text, {
    structuredOrigin: transcript.messages[2]!.structuredOrigin,
  });
  assert.ok(stripe);
  assert.equal(stripe.kind, "mcpfs");
  assert.equal(stripe.category, "mcp");
  assert.equal(stripe.tone, "success");
  assert.equal(stripe.iconEmoji, "💳");
  assert.equal(stripe.title, "Stripe: Payment succeeded");
  assert.equal(stripe.detail, "$42.00 · acme@example.com");
  assert.equal(stripe.url, "https://dashboard.stripe.com/payments/pi_1");
  assert.ok(stripe.jsonText?.includes('"amount": 4200'));
  assert.equal(stripe.bodyText, "");

  // 4. Structured `mcpfs_event` without `display` -> Clankmail mail badge.
  const mail = parseSystemEventMessage(transcript.messages[3]!.text, {
    structuredOrigin: transcript.messages[3]!.structuredOrigin,
  });
  assert.ok(mail);
  assert.equal(mail.category, "mail");
  assert.equal(mail.icon, "mail");
  assert.equal(mail.title, "Clankmail: You got mail!");
  assert.equal(mail.detail, "leo@clank.im");

  // 5. Structured `supervision` -> worker finished badge.
  const sup = parseSystemEventMessage(transcript.messages[4]!.text, {
    structuredOrigin: transcript.messages[4]!.structuredOrigin,
  });
  assert.ok(sup);
  assert.equal(sup.kind, "supervision");
  assert.equal(sup.tone, "success");
  assert.equal(sup.icon, "check");
  assert.equal(sup.title, "🧪 API Tests finished");
  assert.equal(sup.detail, "All 42 tests passed.");

  // 6. Structured `timer` -> Timer badge with Timer ID metadata.
  const timer = parseSystemEventMessage(transcript.messages[5]!.text, {
    structuredOrigin: transcript.messages[5]!.structuredOrigin,
  });
  assert.ok(timer);
  assert.equal(timer.kind, "timer");
  assert.equal(timer.icon, "clock");
  assert.equal(timer.title, "Timer: Check CI");
  assert.equal(timer.detail, "Verify deploy health now.");
  assert.ok(timer.metadata.some(m => m.label === "Timer ID" && m.value === "tmr_1"));

  // 7. Human turn has no structuredOrigin -> remains null (normal blue bubble).
  assert.equal(transcript.messages[6]!.structuredOrigin, undefined);
  assert.equal(parseSystemEventMessage(transcript.messages[6]!.text), null);

  // Unsafe URL in structured display metadata is still stripped defensively.
  const unsafe = parseSystemEventMessage("event", {
    structuredOrigin: {
      kind: "mcpfs_event",
      server: "acme",
      eventName: "upstream.event",
      display: { title: "Alert", url: "javascript:alert(1)" },
    },
  });
  assert.ok(unsafe);
  assert.equal(unsafe.url, null);
});

test("legacy fallback handles historical bracketed coordinator headers and bare [From agent] without false-positiving on human prose", () => {
  // Historical live string from `axo_cloud:98bf01e6` before structured `axoOrigin`:
  const historicalCoord = parseSystemEventMessage(
    "[From mcpfs Coordinator (958775a4) — Read-Only Triage]\n\n### Acknowledgment\nStanding by on read-only triage.",
  );
  assert.ok(historicalCoord);
  assert.equal(historicalCoord.category, "agent");
  assert.equal(historicalCoord.title, "Message from mcpfs Coordinator");
  assert.equal(historicalCoord.agent?.senderName, "mcpfs Coordinator");
  assert.equal(historicalCoord.agent?.senderId, "958775a4");
  assert.equal(historicalCoord.detail, "Acknowledgment");

  // Bare `[From agent]` fallback.
  const bareAgent = parseSystemEventMessage(
    "[From agent]\n\nAcknowledged — Clankmail Coordinator standing by.",
  );
  assert.ok(bareAgent);
  assert.equal(bareAgent.category, "agent");
  assert.equal(bareAgent.title, "Message from another agent");
  assert.equal(bareAgent.detail, "Acknowledged — Clankmail Coordinator standing by.");

  // Human prose starting with `[From my ...]` or inline `[From ...]` stays a blue bubble.
  for (const human of [
    "[From my perspective]\nI think we should ship this cleanly.",
    "[From our team]\nHere are the release notes.",
    "[From my laptop] quick note for later",
    "[From Clankmail Coordinator] inline text without newline",
    "Acknowledged — looks great!",
  ]) {
    assert.equal(parseSystemEventMessage(human), null, `human prose must stay blue bubble: ${JSON.stringify(human)}`);
  }
});

test("queued host entries (axo.command.queued) carry structured axoOrigin and parse cleanly alongside raw event text", () => {
  const queuedRecord = (cursor: number, data: Record<string, unknown>): TranscriptRecord => ({
    cursor,
    id: `q${cursor}`,
    format: "pi/3",
    line: JSON.stringify({
      type: "custom",
      id: `q${cursor}`,
      parentId: null,
      timestamp: "2026-12-23T03:00:00.000Z",
      customType: "axo.command.queued",
      data,
    }),
  });

  const transcript = new ChatTranscript();
  transcript.append([
    queuedRecord(1, {
      commandId: "cmd-mail",
      delivery: "followUp",
      text: [
        "[mcpfs event: upstream.event (clankmail)]",
        "id=evt_q1 | sub=sub_1 | cursor=seq:99 | eventType=mail.received | timestamp=2026-12-23T03:00:00.000Z",
        "```json",
        JSON.stringify({ server: "clankmail", eventType: "mail.received", payload: { address: "leo@clank.im", count: 1 } }),
        "```",
      ].join("\n"),
      attachments: [],
    }),
    queuedRecord(2, {
      commandId: "cmd-coord",
      delivery: "followUp",
      text: "Please report status once tests finish.",
      attachments: [],
      axoOrigin: {
        kind: "agent",
        sender: { id: "macbook:coord-1", name: "Axo Coordinator", emoji: "🧭" },
      },
    }),
    queuedRecord(3, {
      commandId: "cmd-human",
      delivery: "followUp",
      text: "Check the screenshot after that.",
      attachments: [],
    }),
  ]);

  assert.equal(transcript.queued.length, 3);
  const [firstQueued, secondQueued, thirdQueued] = transcript.queued;
  assert.ok(firstQueued && secondQueued && thirdQueued);
  assert.equal(firstQueued.origin, undefined);
  assert.deepEqual(secondQueued.origin, {
    kind: "agent",
    sender: { id: "macbook:coord-1", name: "Axo Coordinator", emoji: "🧭" },
  });
  assert.equal(thirdQueued.origin, undefined);

  const mailEvent = parseSystemEventMessage(firstQueued.text, { structuredOrigin: firstQueued.origin });
  assert.ok(mailEvent);
  assert.equal(mailEvent.category, "mail");
  assert.equal(mailEvent.icon, "mail");
  assert.equal(mailEvent.title, "Clankmail: You got mail!");
  assert.equal(mailEvent.detail, "leo@clank.im");

  const coordEvent = parseSystemEventMessage(secondQueued.text, { structuredOrigin: secondQueued.origin });
  assert.ok(coordEvent);
  assert.equal(coordEvent.category, "agent");
  assert.equal(coordEvent.icon, "arrowLeft");
  assert.equal(coordEvent.title, "Message from 🧭 Axo Coordinator");
  assert.equal(coordEvent.detail, "Please report status once tests finish.");

  assert.equal(parseSystemEventMessage(thirdQueued.text, { structuredOrigin: thirdQueued.origin }), null);
});
