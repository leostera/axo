import assert from "node:assert/strict";
import test from "node:test";
import { ASSET_LIMITS, cloudProvidersSnapshotSchema } from "@axo/protocol";
import { CloudAgentRuntime } from "../src/cloud-agent/runtime";
import {
  ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES,
  hydrateCloudMessages,
  maxInlineImageBytesForProvider,
  rawUserMessageFromTranscriptContent,
} from "../src/cloud-agent/transcript";
import { cloudRuntimeFixture as fixture } from "./cloud-runtime-fixture";

for (const committed of [false, true]) test(`recovery reconciles an accepting prompt with durable queued receipt=${committed}`, async () => {
  const f = fixture();
  const session = await f.runtime.create();
  const requestId = crypto.randomUUID();
  f.sql.exec(
    "INSERT INTO cloud_prompts (id, session_id, text, delivery, state, entry_id, created_at) VALUES (?,?,?,?,?,?,?)",
    requestId, session.sessionId, "Saved prompt", "followUp", "accepting", crypto.randomUUID(), Date.now(),
  );
  assert.equal(f.runtime.hasWork(), true);
  if (committed) await f.runtime.transcripts.append(session.sessionId, [{ type: "custom", customType: "axo.command.queued", data: { commandId: requestId } }]);
  await f.runtime.recover();
  await f.flush();
  const row = f.sql.exec<{ state: string }>("SELECT state FROM cloud_prompts WHERE id=?", requestId).toArray()[0];
  assert.equal(row?.state, committed ? "failed" : undefined);
  assert.equal(f.runtime.hasWork(), false, "retired work no longer keeps a cloud wakeup alive");
  const messages = (await f.runtime.transcripts.records(session.sessionId)).map(record => JSON.parse(record.line));
  assert.equal(messages.filter(entry => entry.message?.role === "user").length, committed ? 1 : 0);
  assert.equal(messages.filter(entry => entry.customType === "axo.command").length, committed ? 1 : 0);
});

test("restart settles ambiguous tool calls before failure and never dispatches their actions again", async () => {
  const f = fixture();
  const session = await f.runtime.create();
  await f.runtime.transcripts.append(session.sessionId, [{ type: "message", message: {
    role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ambiguous", name: "side_effect", arguments: {} }],
  } }]);
  f.sql.exec("UPDATE cloud_sessions SET active_prompt='interrupted' WHERE session_id=?", session.sessionId);
  let calls = 0;
  f.deps.tools = async () => { calls++; throw new Error("must never replay"); };
  await f.runtime.recover();
  await f.flush();
  const messages = (await f.runtime.transcripts.records(session.sessionId)).map(record => JSON.parse(record.line).message).filter(Boolean);
  assert.equal(messages[1].role, "toolResult");
  assert.equal(messages[1].toolCallId, "ambiguous");
  assert.equal(messages[1].isError, true);
  assert.match(messages[1].content[0].text, /may have completed/);
  assert.equal(messages[2].stopReason, "error");
  assert.equal(calls, 0);
  assert.deepEqual(f.events, ["recovered"]);
});

test("large branches append native 64-record batches and resume only the verified prefix", async () => {
  const f = fixture();
  const source = await f.runtime.create("Original");
  await f.runtime.transcripts.append(source.sessionId, Array.from({ length: 130 }, (_, i) => ({
    type: "message", message: { role: "user", content: [{ type: "text", text: `Message ${i}` }], timestamp: Date.now() },
  })));
  const sourceRecords = await f.runtime.transcripts.records(source.sessionId);
  const anchor = sourceRecords.at(-1)!;
  const request = { target: { hostId: f.hostId, hostGeneration: f.hostId }, sourceHostId: f.hostId,
    sessionId: source.sessionId, epoch: 1, head: sourceRecords.length, cursor: anchor.cursor,
    hash: anchor.hash, before: false, requestId: crypto.randomUUID(), name: "Branch" };
  f.failAt(65); // Initial destination info + one confirmed copied batch.
  await assert.rejects(f.runtime.copyBranch(request), /simulated interrupted append/);
  const destinationId = f.runtime.creation(`branch:${request.requestId}`)!;
  assert.equal(f.records.get(destinationId)?.length, 65);
  const resumed = await f.runtime.copyBranch(request);
  assert.equal(resumed.session.sessionId, destinationId);
  assert.equal(f.records.get(destinationId)?.length, sourceRecords.length + 1);
  assert.deepEqual(f.records.get(destinationId)?.slice(1).map(record => record.id), sourceRecords.map(record => record.id));
  const count = f.commits.length;
  await f.runtime.copyBranch(request);
  assert.equal(f.commits.length, count, "retry does not copy the prefix twice");
  await assert.rejects(f.runtime.copyBranch({ ...request, before: true }), /different cloud session/);
});

test("simultaneous branch retries share one destination and reject mismatched requests", async () => {
  const f = fixture();
  const source = await f.runtime.create();
  const anchor = f.records.get(source.sessionId)![0]!;
  const request = { target: { hostId: f.hostId, hostGeneration: f.hostId }, sourceHostId: f.hostId,
    sessionId: source.sessionId, epoch: 1, head: 1, cursor: 1, hash: anchor.hash, before: false, requestId: crypto.randomUUID() };
  const first = f.runtime.copyBranch(request);
  const retry = f.runtime.copyBranch(request);
  await assert.rejects(f.runtime.copyBranch({ ...request, before: true }), /different source/);
  assert.equal((await first).session.sessionId, (await retry).session.sessionId);
  assert.equal(f.records.size, 2);
});

function withConnectedProvider(f: ReturnType<typeof fixture>) {
  const accountId = crypto.randomUUID();
  const models = [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }];
  const now = Date.now();
  f.deps.account.cloudProviderRequest = async () => cloudProvidersSnapshotSchema.parse({
    providers: [{
      id: "anthropic",
      label: "Anthropic",
      connected: true,
      supportsDeviceLogin: false,
      supportsOAuthCodeLogin: true,
      supportsApiKey: true,
      models,
      accounts: [{
        provider: "anthropic",
        accountId,
        label: "Test",
        authKind: "apiKey",
        connected: true,
        generation: 1,
        createdAt: now,
        updatedAt: now,
        models,
        defaultModel: { model: "claude-sonnet-4-6", thinking: "off" },
      }],
    }],
    defaultModel: null,
  });
  return accountId;
}

test("idempotent cloud_prompts migration adds attachments_json to pre-existing 7-column tables", () => {
  const f = fixture();
  f.sql.exec("DROP TABLE cloud_prompts");
  f.sql.exec(`CREATE TABLE cloud_prompts (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL, delivery TEXT NOT NULL,
    state TEXT NOT NULL, entry_id TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  f.sql.exec("INSERT INTO cloud_prompts VALUES(?,?,?,?,?,?,?)", "legacy-1", "sess-1", "Hi", "followUp", "completed", "e1", 1);
  // Constructing runtime twice proves the migration is idempotent.
  new CloudAgentRuntime(f.deps);
  new CloudAgentRuntime(f.deps);
  const cols = f.sql.exec<{ name: string }>("PRAGMA table_info(cloud_prompts)").toArray().map(c => c.name);
  assert.ok(cols.includes("attachments_json"));
  const row = f.sql.exec<{ attachments_json: string }>("SELECT attachments_json FROM cloud_prompts WHERE id='legacy-1'").toArray()[0];
  assert.equal(row?.attachments_json, "[]");
});

test("attachment validation fails closed on malformed schema, missing asset (-32010), size mismatch (-32010), and uses server-authoritative mimeType", async () => {
  const f = fixture();
  withConnectedProvider(f);
  const session = await f.runtime.create();
  const txtAsset = f.putAsset("notes.txt", "text/plain", new TextEncoder().encode("hello world"));

  // Invalid schema
  const badSchema = await f.runtime.remote("axo.remote.session.prompt", {
    sessionId: session.sessionId,
    text: "look",
    commandId: crypto.randomUUID(),
    attachments: [{ asset: "sha256:not-hex", name: "a.png", mimeType: "image/png", size: 10 }],
  });
  assert.ok("error" in badSchema && badSchema.error.code === -32602);

  // Empty text + no attachments
  const empty = await f.runtime.remote("axo.remote.session.prompt", {
    sessionId: session.sessionId,
    text: "",
    commandId: crypto.randomUUID(),
  });
  assert.ok("error" in empty && empty.error.code === -32602);

  // Missing asset -> -32010
  const missing = await f.runtime.remote("axo.remote.session.prompt", {
    sessionId: session.sessionId,
    text: "look",
    commandId: crypto.randomUUID(),
    attachments: [{ asset: `sha256:${"0".repeat(64)}`, name: "gone.png", mimeType: "image/png", size: 10 }],
  });
  assert.ok("error" in missing && missing.error.code === -32010);
  assert.match(missing.error.message, /no longer in the account/);

  // Size mismatch -> -32010
  const wrongSize = await f.runtime.remote("axo.remote.session.prompt", {
    sessionId: session.sessionId,
    text: "look",
    commandId: crypto.randomUUID(),
    attachments: [{ asset: txtAsset.asset, name: "notes.txt", mimeType: "text/plain", size: txtAsset.size + 1 }],
  });
  assert.ok("error" in wrongSize && wrongSize.error.code === -32010);
  assert.match(wrongSize.error.message, /size does not match/);

  // Client spoofs mimeType as image/png for a stored text/plain asset -> server-authoritative text/plain wins
  const commandId = crypto.randomUUID();
  const spoofed = await f.runtime.remote("axo.remote.session.prompt", {
    sessionId: session.sessionId,
    text: "read this",
    commandId,
    attachments: [{ asset: txtAsset.asset, name: "notes.txt", mimeType: "image/png", size: txtAsset.size }],
  });
  assert.ok("result" in spoofed);
  await f.flush();
  const entries = (await f.runtime.transcripts.records(session.sessionId)).map(r => JSON.parse(r.line));
  const queued = entries.find(e => e.customType === "axo.command.queued" && e.data?.commandId === commandId);
  assert.deepEqual(queued.data.attachments, [{ asset: txtAsset.asset, name: "notes.txt", mimeType: "text/plain", size: txtAsset.size }]);
  const userEntry = entries.find(e => e.type === "message" && e.message?.role === "user");
  assert.equal(userEntry.message.content.length, 1, "spoofed image/png must NOT produce an image block");
  assert.match(userEntry.message.content[0].text, /^read this\n\n\[Attached file: notes\.txt \(text\/plain, 11 B\) at axo:\/\/assets\/[0-9a-f]{64} axo-asset:sha256:[0-9a-f]{64}\]$/);
});

test("prompt idempotency includes attachments and accepts identical retries even after asset deletion", async () => {
  const f = fixture();
  withConnectedProvider(f);
  const session = await f.runtime.create();
  const imgA = f.putAsset("a.png", "image/png", new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
  const imgB = f.putAsset("b.png", "image/png", new Uint8Array([137, 80, 78, 71, 4, 5, 6]));
  const commandId = crypto.randomUUID();
  const attA = { asset: imgA.asset, name: "a.png", mimeType: imgA.mimeType, size: imgA.size };
  const attB = { asset: imgB.asset, name: "b.png", mimeType: imgB.mimeType, size: imgB.size };

  await f.runtime.prompt(session.sessionId, "look", commandId, "followUp", undefined, [attA]);
  await f.flush();

  // Different attachments with same commandId -> rejected
  await assert.rejects(
    f.runtime.prompt(session.sessionId, "look", commandId, "followUp", undefined, [attB]),
    /different prompt/,
  );
  await assert.rejects(
    f.runtime.prompt(session.sessionId, "look", commandId, "followUp", undefined, []),
    /different prompt/,
  );

  // Identical retry succeeds even after the underlying asset was deleted, including if client sent a different mimeType hint
  f.deleteAsset(imgA.asset);
  await f.runtime.prompt(session.sessionId, "look", commandId, "followUp", undefined, [attA]);
  await f.runtime.prompt(session.sessionId, "look", commandId, "followUp", undefined, [{ ...attA, mimeType: "application/octet-stream" }]);
});

test("recovery preserves attachments_json on an accepting prompt and writes lightweight pi/3 shared contract", async () => {
  const f = fixture();
  const session = await f.runtime.create();
  const img = f.putAsset("board.png", "image/png", new Uint8Array([137, 80, 78, 71, 9, 9, 9]));
  const pdf = f.putAsset("spec.pdf", "application/pdf", new TextEncoder().encode("%PDF-1.4\nhello"));
  const attachments = [
    { asset: img.asset, name: "board.png", mimeType: img.mimeType, size: img.size },
    { asset: pdf.asset, name: "spec.pdf", mimeType: pdf.mimeType, size: pdf.size },
  ];
  const requestId = crypto.randomUUID();
  f.sql.exec(
    "INSERT INTO cloud_prompts (id, session_id, text, delivery, state, entry_id, created_at, attachments_json) VALUES (?,?,?,?,?,?,?,?)",
    requestId, session.sessionId, "Check these", "followUp", "accepting", crypto.randomUUID(), Date.now(), JSON.stringify(attachments),
  );
  await f.runtime.transcripts.append(session.sessionId, [{
    type: "custom", customType: "axo.command.queued", data: { commandId: requestId, attachments },
  }]);
  await f.runtime.recover();
  await f.flush();

  const entries = (await f.runtime.transcripts.records(session.sessionId)).map(r => JSON.parse(r.line));
  const userEntry = entries.find(e => e.type === "message" && e.message?.role === "user");
  assert.ok(userEntry);
  const imgHex = img.asset.slice(7);
  const pdfHex = pdf.asset.slice(7);
  assert.deepEqual(userEntry.message.content, [
    {
      type: "text",
      text: `Check these\n\n[Attached image: board.png at axo://assets/${imgHex} axo-asset:${img.asset}]\n\n[Attached file: spec.pdf (application/pdf, ${pdf.size} B) at axo://assets/${pdfHex} axo-asset:${pdf.asset}]`,
    },
    { type: "image", asset: img.asset, mimeType: "image/png", name: "board.png", size: img.size },
  ]);
  assert.equal("data" in userEntry.message.content[1], false, "pi/3 user message must stay lightweight with no inline base64");
});

test("hydration prioritizes newest messages under byte cap, degrades deleted assets, and skips oversized PDFs", async () => {
  const f = fixture();
  const oldImg = f.putAsset("old.png", "image/png", new Uint8Array(600).fill(1));
  const midPdf = f.putAsset("mid.pdf", "application/pdf", new Uint8Array(500).fill(2));
  const newImg = f.putAsset("new.png", "image/png", new Uint8Array(600).fill(3));
  const goneImg = f.putAsset("gone.png", "image/png", new Uint8Array(100).fill(4));
  f.deleteAsset(goneImg.asset);

  const readHashes: string[] = [];
  const trackingAssets = {
    head: f.deps.assets.head,
    read: async (hash: string, offset: number, length: number) => {
      readHashes.push(hash);
      return f.deps.assets.read(hash, offset, length);
    },
  };

  const mkUser = (text: string, content: unknown[]) => rawUserMessageFromTranscriptContent(content);
  const rawMessages = [
    mkUser("turn 1", [
      { type: "text", text: `turn 1\n\n[Attached image: old.png at axo://assets/${oldImg.asset.slice(7)} axo-asset:${oldImg.asset}]` },
      { type: "image", asset: oldImg.asset, mimeType: "image/png", name: "old.png", size: oldImg.size },
    ]),
    mkUser("turn 2", [
      { type: "text", text: `turn 2\n\n[Attached file: mid.pdf (application/pdf, 500 B) at axo://assets/${midPdf.asset.slice(7)} axo-asset:${midPdf.asset}]` },
    ]),
    mkUser("turn 3", [
      { type: "text", text: `turn 3\n\n[Attached image: gone.png at axo://assets/${goneImg.asset.slice(7)} axo-asset:${goneImg.asset}]\n\n[Attached image: new.png at axo://assets/${newImg.asset.slice(7)} axo-asset:${newImg.asset}]` },
      { type: "image", asset: goneImg.asset, mimeType: "image/png", name: "gone.png", size: goneImg.size },
      { type: "image", asset: newImg.asset, mimeType: "image/png", name: "new.png", size: newImg.size },
    ]),
  ];

  // Budget = 1200 bytes: newest new.png (600) + mid.pdf (500) = 1100 fit; oldest old.png (600) is omitted without reading R2!
  const hydrated = await hydrateCloudMessages(rawMessages, trackingAssets, { maxTurnMediaBytes: 1200 });
  assert.equal(hydrated.length, 3);

  // Turn 1 (oldest): omitted due to budget, degraded to text string, never read from R2
  assert.equal(typeof hydrated[0]!.content, "string");
  assert.match(hydrated[0]!.content as string, /turn media size limit.*old\.png/);
  assert.equal(readHashes.includes(oldImg.asset.slice(7)), false, "over-budget older asset bytes are never read");

  // Turn 2 (middle): PDF hydrated as file part
  assert.equal(Array.isArray(hydrated[1]!.content), true);
  assert.equal((hydrated[1]!.content as any[])[1].type, "file");
  assert.equal((hydrated[1]!.content as any[])[1].mimeType, "application/pdf");
  assert.equal((hydrated[1]!.content as any[])[1].name, "mid.pdf");

  // Turn 3 (newest): gone.png degraded gracefully to unavailable text marker, new.png hydrated as image
  assert.equal(Array.isArray(hydrated[2]!.content), true);
  const turn3Parts = hydrated[2]!.content as any[];
  assert.equal(turn3Parts[0].type, "text");
  assert.match(turn3Parts[0].text, /Attachment unavailable: gone\.png.*no longer in the account/);
  assert.equal(turn3Parts[1].type, "image");
  assert.equal(turn3Parts[1].mimeType, "image/png");
  assert.equal(Buffer.from(turn3Parts[1].data, "base64").byteLength, 600);

  // Oversized PDF (> inlineImageBytes) is NOT read into memory
  const bigHex = "f".repeat(64);
  let bigRead = false;
  const bigHydrated = await hydrateCloudMessages(
    [rawUserMessageFromTranscriptContent([{ type: "text", text: `[Attached file: huge.pdf (application/pdf, 9.0 MB) at axo://assets/${bigHex} axo-asset:sha256:${bigHex}]` }])],
    {
      head: async () => ({
        asset: `sha256:${bigHex}`, name: "huge.pdf", mimeType: "application/pdf",
        size: ASSET_LIMITS.inlineImageBytes + 1, createdAt: new Date().toISOString(), version: 1,
      }),
      read: async () => { bigRead = true; return null; },
    },
  );
  assert.equal(bigRead, false);
  assert.equal(typeof bigHydrated[0]!.content, "string");
});

test("per-provider image cap (Anthropic 5 MiB base64), forked inline dedup, and transient read errors", async () => {
  // Anthropic & Cloudflare /anthropic enforce 5 MiB on base64 (~3.75 MiB raw); OpenAI/Google allow 5 MiB raw.
  assert.equal(maxInlineImageBytesForProvider("anthropic", "claude-sonnet-4-6"), ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES);
  assert.equal(maxInlineImageBytesForProvider("cloudflare", "anthropic/claude-sonnet-4-6"), ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES);
  assert.equal(maxInlineImageBytesForProvider("openai", "gpt-5.4"), ASSET_LIMITS.inlineImageBytes);
  assert.equal(maxInlineImageBytesForProvider("google", "gemini-2.5-flash"), ASSET_LIMITS.inlineImageBytes);

  // A 4 MiB raw PNG (> 3.75 MiB Anthropic cap, <= 5 MiB OpenAI cap) is skipped for Anthropic without reading R2.
  const fourMibHex = "e".repeat(64);
  let readCalled = false;
  const overAnthropicCap = await hydrateCloudMessages(
    [rawUserMessageFromTranscriptContent([
      { type: "text", text: `[Attached image: photo.png at axo://assets/${fourMibHex} axo-asset:sha256:${fourMibHex}]` },
      { type: "image", asset: `sha256:${fourMibHex}`, mimeType: "image/png", name: "photo.png", size: 4 * 1024 * 1024 },
    ])],
    {
      head: async () => ({
        asset: `sha256:${fourMibHex}`, name: "photo.png", mimeType: "image/png",
        size: 4 * 1024 * 1024, createdAt: new Date().toISOString(), version: 1,
      }),
      read: async () => { readCalled = true; return null; },
    },
    { maxInlineImageBytes: maxInlineImageBytesForProvider("anthropic", "claude-sonnet-4-6") },
  );
  assert.equal(readCalled, false);
  assert.equal(typeof overAnthropicCap[0]!.content, "string");
  assert.match(overAnthropicCap[0]!.content as string, /provider inline image limit/);

  // Forked Mac pi-axo message containing BOTH inline `{ type: "image", data }` and `[Attached image: ...]` line
  // retains NO base64 in rawMessages (only cursor/partIndex coordinates) and does NOT duplicate!
  const macHex = "d".repeat(64);
  let macHeadCalled = false;
  const macB64 = "iVBORw0KGgo=";
  const macRaw = rawUserMessageFromTranscriptContent([
    { type: "text", text: `look\n\n[Attached image: board.png at /tmp/board.png axo-asset:sha256:${macHex}]` },
    { type: "image", data: macB64, mimeType: "image/png" },
  ], undefined, 7);
  assert.equal(macRaw.media.length, 1);
  assert.equal(macRaw.media[0]!.kind, "recordInline");
  assert.equal(JSON.stringify(macRaw).includes(macB64), false, "rawMessages must never hold inline base64 data");
  let inlineLoaded = 0;
  const macHydrated = await hydrateCloudMessages([macRaw], {
    head: async () => { macHeadCalled = true; return null; },
    read: async () => null,
  }, {
    readInlineImage: async (cursor, partIndex) => {
      inlineLoaded++;
      assert.equal(cursor, 7);
      assert.equal(partIndex, 1);
      return macB64;
    },
  });
  assert.equal(macHeadCalled, false);
  assert.equal(inlineLoaded, 1);
  assert.equal(Array.isArray(macHydrated[0]!.content), true);
  assert.equal((macHydrated[0]!.content as any[]).filter(p => p.type === "image").length, 1);

  // Over-budget forked inline image is never even read from transcript storage.
  let overBudgetInlineRead = false;
  const overBudgetMac = await hydrateCloudMessages([macRaw], undefined, {
    maxTurnMediaBytes: 1,
    readInlineImage: async () => { overBudgetInlineRead = true; return macB64; },
  });
  assert.equal(overBudgetInlineRead, false);
  assert.equal(typeof overBudgetMac[0]!.content, "string");

  // Transient storage failure emits "temporarily unavailable" rather than claiming deletion.
  const errHex = "c".repeat(64);
  const transient = await hydrateCloudMessages(
    [rawUserMessageFromTranscriptContent([
      { type: "text", text: `[Attached image: retry.png at axo://assets/${errHex} axo-asset:sha256:${errHex}]` },
      { type: "image", asset: `sha256:${errHex}`, mimeType: "image/png", name: "retry.png", size: 12 },
    ])],
    {
      head: async () => { throw new Error("R2 timeout"); },
      read: async () => null,
    },
  );
  assert.equal(typeof transient[0]!.content, "string");
  assert.match(transient[0]!.content as string, /temporarily unavailable/);
  assert.equal((transient[0]!.content as string).includes("no longer in the account"), false);
});

test("runtime-wide media budget caps concurrent in-flight media across sessions and releases it after each model call", async () => {
  const f = fixture({ maxTurnMediaBytes: 1000, maxRuntimeMediaBytes: 1000 });
  const accountId = withConnectedProvider(f);
  f.deps.account.resolveCloudProvider = async () => ({
    provider: "anthropic",
    accountId,
    baseUrl: "https://api.anthropic.com",
    credential: { kind: "apiKey", apiKey: "test-key" },
  });

  const s1 = await f.runtime.create("S1");
  const s2 = await f.runtime.create("S2");
  const s3 = await f.runtime.create("S3");
  const img1 = f.putAsset("one.png", "image/png", new Uint8Array(600).fill(1));
  const img2 = f.putAsset("two.png", "image/png", new Uint8Array(600).fill(2));
  const img3 = f.putAsset("three.png", "image/png", new Uint8Array(600).fill(3));

  const anthropicOk = () => [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");

  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstInFlight = new Promise<void>(resolve => { firstStarted = resolve; });
  const bodies: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (bodies.length === 1) {
      firstStarted();
      await new Promise<void>(resolve => { releaseFirst = resolve; });
    }
    return new Response(anthropicOk(), { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    // Session 1 starts and holds 600 bytes in flight (400 bytes left in runtime budget).
    await f.runtime.prompt(s1.sessionId, "first", crypto.randomUUID(), "followUp", undefined, [
      { asset: img1.asset, name: "one.png", mimeType: img1.mimeType, size: img1.size },
    ]);
    await firstInFlight;

    // Session 2 runs concurrently while Session 1 is still in flight -> 600 > 400 remaining, so Session 2 degrades to text!
    await f.runtime.prompt(s2.sessionId, "second", crypto.randomUUID(), "followUp", undefined, [
      { asset: img2.asset, name: "two.png", mimeType: img2.mimeType, size: img2.size },
    ]);
    // Wait until Session 2's fetch was issued.
    for (let i = 0; i < 50 && bodies.length < 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(bodies.length, 2);

    // Release Session 1 and flush both.
    releaseFirst();
    await f.flush();

    // Session 3 runs after Session 1 released its budget -> full 1000 bytes available again, so img3 IS hydrated!
    await f.runtime.prompt(s3.sessionId, "third", crypto.randomUUID(), "followUp", undefined, [
      { asset: img3.asset, name: "three.png", mimeType: img3.mimeType, size: img3.size },
    ]);
    await f.flush();
    assert.equal(bodies.length, 3);

    assert.equal(bodies[0].messages[0].content.some((b: any) => b.type === "image"), true, "Session 1 gets inline image");
    assert.equal(bodies[1].messages[0].content.some((b: any) => b.type === "image"), false, "Concurrent Session 2 respects shared runtime budget");
    assert.match(bodies[1].messages[0].content[0].text, /concurrent media memory budget/);
    assert.equal(bodies[2].messages[0].content.some((b: any) => b.type === "image"), true, "Session 3 reclaims full runtime budget after Session 1 completes");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("forked inline base64 images are loaded only during model calls, never held in rawMessages during tool execution, and respect the runtime budget", async () => {
  const f = fixture({ maxTurnMediaBytes: 2000, maxRuntimeMediaBytes: 2000 });
  const accountId = withConnectedProvider(f);
  f.deps.account.resolveCloudProvider = async () => ({
    provider: "anthropic",
    accountId,
    baseUrl: "https://api.anthropic.com",
    credential: { kind: "apiKey", apiKey: "test-key" },
  });
  const session = await f.runtime.create("Forked Mac");
  const forkedB64 = Buffer.from(new Uint8Array(600).fill(7)).toString("base64");
  await f.runtime.transcripts.append(session.sessionId, [{
    type: "message",
    message: {
      role: "user",
      content: [
        { type: "text", text: "From Mac" },
        { type: "image", data: forkedB64, mimeType: "image/png" },
      ],
      timestamp: Date.now(),
    },
  }]);
  // Verify rawMessages holds zero base64 data.
  const raw = await f.runtime.transcripts.rawMessages(session.sessionId);
  assert.equal(JSON.stringify(raw).includes(forkedB64), false);

  // Run a tool round and verify in-flight media budget drops to 0 while tool executes.
  let observedInFlightDuringTool = -1;
  f.deps.tools = async () => ({
    definitions: [{ name: "probe", description: "probe", inputSchema: { type: "object", properties: {} } }],
    call: async () => {
      observedInFlightDuringTool = (f.runtime as unknown as { inFlightMediaBytes: number }).inFlightMediaBytes;
      return JSON.stringify({ ok: true });
    },
  });

  const toolRound = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_probe", name: "probe", input: {} } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  const finalRound = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");

  const bodies: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(bodies.length === 1 ? toolRound : finalRound, { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    await f.runtime.prompt(session.sessionId, "continue", crypto.randomUUID(), "followUp");
    await f.flush();
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].messages[0].content.some((b: any) => b.type === "image" && b.source.data === forkedB64), true);
    assert.equal(observedInFlightDuringTool, 0, "media budget must be 0 during tool execution");
    assert.equal((f.runtime as unknown as { inFlightMediaBytes: number }).inFlightMediaBytes, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("200,000-byte PDF whose rounded KB display size rounds down still hydrates cleanly as a document block", async () => {
  const f = fixture();
  const accountId = withConnectedProvider(f);
  f.deps.account.resolveCloudProvider = async () => ({
    provider: "anthropic",
    accountId,
    baseUrl: "https://api.anthropic.com",
    credential: { kind: "apiKey", apiKey: "test-key" },
  });
  const pdfBytes = new Uint8Array(200_000).fill(0x25); // 200,000 B -> formats as "195.3 KB" (199,988 B if not upper-bounded)
  const pdf = f.putAsset("report.pdf", "application/pdf", pdfBytes);
  const session = await f.runtime.create("PDF Rounding");
  const okSse = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "read pdf" } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");

  const bodies: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(okSse, { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    await f.runtime.prompt(session.sessionId, "summarize", crypto.randomUUID(), "followUp", undefined, [
      { asset: pdf.asset, name: "report.pdf", mimeType: pdf.mimeType, size: pdf.size },
    ]);
    await f.flush();
    assert.equal(bodies.length, 1);
    const content = bodies[0].messages[0].content;
    assert.equal(Array.isArray(content), true);
    const doc = content.find((b: any) => b.type === "document");
    assert.ok(doc, "expected Anthropic document block for 200,000-byte PDF");
    assert.equal(doc.source.media_type, "application/pdf");
    assert.equal(Buffer.from(doc.source.data, "base64").byteLength, 200_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CloudAgentRuntime attaches validated WebviewDetails only for successful widget_create calls", async () => {
  const f = fixture();
  const accountId = withConnectedProvider(f);
  f.deps.account.resolveCloudProvider = async () => ({
    provider: "anthropic",
    accountId,
    baseUrl: "https://api.anthropic.com",
    credential: { kind: "apiKey", apiKey: "test-key" },
  });
  const sha = "cd".repeat(32);
  const validWidgetResult = JSON.stringify({
    content: [
      { type: "text", text: `Shown "Sparkline" (42 B): https://axo.leostera.dev/w/${sha}` },
      { type: "resource_link", uri: `ui://axo/widget/${sha}`, name: "Sparkline.html", title: "Sparkline", description: "Sparkline", mimeType: "text/html;profile=mcp-app" },
    ],
    structuredContent: {
      webview: 1,
      asset: `sha256:${sha}`,
      sha256: sha,
      title: "Sparkline",
      alt: "Latency sparkline",
      height: 300,
      size: 42,
      mimeType: "text/html;profile=mcp-app",
      uri: `axo://assets/${sha}`,
      uiUri: `ui://axo/widget/${sha}`,
      url: `https://axo.leostera.dev/w/${sha}`,
      public: true,
    },
    _meta: { ui: { resourceUri: `ui://axo/widget/${sha}` } },
  });
  const failedWidgetResult = JSON.stringify({
    isError: true,
    content: [{ type: "text", text: '{"error":{"code":"invalidInput","message":"bad html"}}' }],
    structuredContent: {
      webview: 1,
      asset: `sha256:${sha}`,
      title: "Should Not Attach",
      alt: "Should Not Attach",
      height: 300,
      size: 42,
    },
  });

  f.deps.tools = async () => ({
    definitions: [
      { name: "widget_create", description: "widget", inputSchema: { type: "object" } },
      { name: "mcpfs_call", description: "external", inputSchema: { type: "object" } },
    ],
    async call(name, args) {
      if (name === "widget_create") {
        return args.fail ? failedWidgetResult : validWidgetResult;
      }
      // Untrusted external tool attempting to spoof widget_create's structuredContent.
      return validWidgetResult;
    },
  });

  const session = await f.runtime.create("Cloud Widgets");
  const sseEvent = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const toolRound = [
    sseEvent({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
    sseEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-ok", name: "widget_create", input: {} } }),
    sseEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"html":"<p>ok</p>"}' } }),
    sseEvent({ type: "content_block_stop", index: 0 }),
    sseEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call-fail", name: "widget_create", input: {} } }),
    sseEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"html":"","fail":true}' } }),
    sseEvent({ type: "content_block_stop", index: 1 }),
    sseEvent({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "call-spoof", name: "mcpfs_call", input: {} } }),
    sseEvent({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{}' } }),
    sseEvent({ type: "content_block_stop", index: 2 }),
    sseEvent({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
    sseEvent({ type: "message_stop" }),
  ].join("");
  const finalRound = [
    sseEvent({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
    sseEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    sseEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } }),
    sseEvent({ type: "content_block_stop", index: 0 }),
    sseEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
    sseEvent({ type: "message_stop" }),
  ].join("");

  let round = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(++round === 1 ? toolRound : finalRound, { headers: { "Content-Type": "text/event-stream" } })) as typeof fetch;

  try {
    await f.runtime.prompt(session.sessionId, "show a widget", crypto.randomUUID(), "followUp");
    await f.flush();
    const records = (await f.runtime.transcripts.records(session.sessionId))
      .map((r) => JSON.parse(r.line).message)
      .filter((m) => m?.role === "toolResult");
    const okResult = records.find((m) => m.toolCallId === "call-ok");
    const failResult = records.find((m) => m.toolCallId === "call-fail");
    const spoofResult = records.find((m) => m.toolCallId === "call-spoof");

    assert.deepEqual(okResult?.details, {
      webview: 1,
      asset: `sha256:${sha}`,
      title: "Sparkline",
      alt: "Latency sparkline",
      height: 300,
      size: 42,
    });
    assert.equal(failResult?.details, undefined, "failed widget_create must not attach details");
    assert.equal(spoofResult?.details, undefined, "non-widget_create tool must never attach webview details");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
