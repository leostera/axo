import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerShareCommand } from "../src/share-command.js";
import { resumeShareStatus, SHARE_STATUS } from "../src/share-status.js";
import { test, type TestContext } from "node:test";
import { publishThroughAxod } from "../src/share-publication.js";
import type { SharedSnapshot } from "../src/share.js";

const snapshot: SharedSnapshot = {
  version: 1,
  title: "axo: share",
  publishedAt: "2026-10-30T00:00:00.000Z",
  messages: [{ id: "m", role: "user", text: "hi", timestamp: 1, tool: null, images: [] }],
};

/** A stand-in for Axod's socket that answers every request with `answer(request)`. */
interface Request { method: string; params: Record<string, unknown> }
async function fakeAxod(answer: (request: Request) => object): Promise<{ socket: string; requests: Request[]; close(): Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "pi-axo-share-"));
  const socket = join(directory, "axod.sock");
  const requests: Request[] = [];
  const server: Server = createServer(connection => {
    let buffered = "";
    connection.on("data", chunk => {
      buffered += chunk.toString("utf8");
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffered.slice(0, newline));
      requests.push(request);
      connection.end(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answer(request) })}\n`);
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  return {
    socket,
    requests,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("a share is published by asking Axod, which answers with the cloud's ID and URL", async t => {
  const axod = await fakeAxod(() => ({ result: { shareId: "AAAAAAAAAAAAAAAAAAAAAA", url: "https://axo.leostera.dev/s/AAAAAAAAAAAAAAAAAAAAAA/axo-share" } }));
  t.after(() => axod.close());
  const published = await publishThroughAxod(axod.socket, snapshot);
  assert.deepEqual(published, { shareId: "AAAAAAAAAAAAAAAAAAAAAA", url: "https://axo.leostera.dev/s/AAAAAAAAAAAAAAAAAAAAAA/axo-share" });
  assert.deepEqual(axod.requests, [{ jsonrpc: "2.0", id: 1, method: "axo.session.share", params: { snapshot } }]);
});

test("the publication transport propagates Axod errors to the command", async t => {
  const axod = await fakeAxod(() => ({ error: { code: -32603, message: "this Mac is not connected to its Axo account" } }));
  t.after(() => axod.close());
  await assert.rejects(publishThroughAxod(axod.socket, snapshot), /not connected to its Axo account/);
});

test("an unexpected answer is not taken for a share", async t => {
  const axod = await fakeAxod(() => ({ result: { shareId: "../../etc", url: "http://example.com" } }));
  t.after(() => axod.close());
  await assert.rejects(publishThroughAxod(axod.socket, snapshot), /unexpected share/);
});

test("no Axod means no share", async () => {
  await assert.rejects(publishThroughAxod(join(tmpdir(), "no-such-axod.sock"), snapshot), /Could not reach Axo/);
});

const askId = "c8a301d2-ed7d-4509-a4b0-af69961f3999";
const receipt = { shareId: "A".repeat(22), url: `https://axo.leostera.dev/s/${"A".repeat(22)}/conversation` };
const secret = "person@example.invalid";
const page = { webview: 1, asset: "sha256:" + "e".repeat(64), height: 200, size: 42, title: "Chart", alt: "Chart description" };
const link = "https://axo.leostera.dev/w/" + page.asset.slice(7);

async function fixture(t: TestContext, answer: (request: Request) => object, recorded?: { type: string; id: string; message: unknown }[], hasRedactor = true) {
  const axod = await fakeAxod(answer);
  t.after(() => axod.close());
  const directory = join(dirname(axod.socket), "preview");
  const branch = recorded ?? [
    { type: "message", message: { role: "user", content: `${secret} ${link}` } },
    { type: "message", message: { role: "assistant", provider: "faux", model: "tiny", content: [{ type: "toolCall", name: "webview", id: "w", arguments: {} }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "w", content: link, details: { ...page, extra: "not public metadata" } } },
  ];
  const updates: Array<{ stage: string; operationId: string; redacted: boolean; error?: string; url?: string }> = [];
  let run!: (args: string, context: ExtensionCommandContext) => Promise<void>;
  const pi = {
    on() {}, registerCommand(_name: string, command: { handler: typeof run }) { run = command.handler; },
    getSessionName: () => "Conversation",
    appendEntry(type: string, update: typeof updates[number]) { assert.equal(type, SHARE_STATUS); updates.push(update); },
  } as unknown as ExtensionAPI;
  let modelCalls = 0;
  const ctx = {
    // There need not be a Pi UI: the person's actual answer arrives on the Axod request.
    hasUI: false, waitForIdle: async () => {}, sessionManager: { getBranch: () => branch },
    modelRegistry: {
      find: () => { modelCalls++; return undefined; },
      getAvailableOfType: (kind: string) => { modelCalls++; return hasRedactor && kind === "chat" ? [{ id: "haiku", provider: "faux" }] : []; },
      complete: async () => { modelCalls++; return { stopReason: "stop", content: [{ type: "text", text: '{"redactions":[]}' }] }; },
    },
  } as unknown as ExtensionCommandContext;
  registerShareCommand(pi, { axodSocketPath: axod.socket, axoSessionId: askId }, directory);
  return { ...axod, directory, run: (args: string) => run(args, ctx), updates, modelCalls: () => modelCalls, pi, ctx };
}

for (const redacted of [false, true]) {
  test(`approval binds a ${redacted ? "redacted" : "no-redact"} snapshot and records its one publication`, async t => {
    const f = await fixture(t, req => {
      if (req.method === "axo.elicitation.request") return { result: { id: askId, action: "accept" } };
      assert.equal(req.method, "axo.session.share");
      assert.equal(f.updates.at(-1)?.stage, "publishing", "durable intent before sending bytes");
      return { result: receipt };
    });
    await f.run(redacted ? "" : "--no-redact");
    assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request", "axo.session.share"]);
    const prompt = f.requests[0]!.params;
    assert.equal(prompt.sessionId, askId);
    assert.match(String(prompt.message), /Anyone with the link/);
    assert.match(String(prompt.message), /Text and tool output are capped/);
    assert.doesNotMatch(String(prompt.message), /\.json|\.axo\/shares/);
    assert.match(String(prompt.message), redacted ? /Widgets are omitted/ : /No text will be redacted/);
    const shared = f.requests[1]!.params.snapshot as SharedSnapshot;
    assert.deepEqual(f.updates.map(u => u.stage), ["preparing", ...(redacted ? ["redacting"] : []), "awaitingApproval", "publishing", "shared"]);
    assert.ok(f.updates.every(u => u.operationId === shared.publicationId && u.redacted === redacted));
    assert.equal(f.updates.at(-1)!.url, receipt.url);
    assert.equal(shared.redaction, redacted ? "redacted" : "none");
    assert.equal(JSON.stringify(shared).includes(secret), !redacted);
    assert.equal(JSON.stringify(shared).includes(page.asset.slice(7)), !redacted);
    assert.deepEqual(shared.messages[1]?.tool?.page, redacted ? undefined : page);
    assert.equal(f.modelCalls() > 0, redacted);
    assert.ok(!JSON.stringify([prompt, f.updates]).includes(secret));
  });
}

for (const flags of ["--no-redact --dry-run", "--dry-run --no-redact", "--dry-run"]) {
  test(`private dry run: ${flags}`, async t => {
    const f = await fixture(t, () => assert.fail("a dry run never contacts Axod"));
    await f.run(flags);
    const final = f.updates.at(-1)!;
    assert.equal(final.stage, "cancelled");
    assert.match(final.error!, /Dry run complete/);
    assert.doesNotMatch(JSON.stringify(f.updates), /\.json|\.axo\/shares/);
    const file = join(f.directory, final.operationId + ".json");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await readFile(file, "utf8")).includes(secret), flags.includes("--no-redact"));
    assert.equal(f.modelCalls() === 0, flags.includes("--no-redact"));
  });
}

for (const result of [{ id: askId, action: "decline" }, { id: askId, action: "cancel" }, { action: "accept" }]) {
  test(`no publication for approval response ${JSON.stringify(result)}`, async t => {
    const f = await fixture(t, () => ({ result }));
    await f.run("--no-redact");
    assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request"]);
    assert.equal(f.updates.at(-1)!.stage, "id" in result ? "cancelled" : "failed");
  });
}

test("a definitive cloud rejection is a failed share without a lookup", async t => {
  const f = await fixture(t, req => req.method === "axo.elicitation.request" ? { result: { id: askId, action: "accept" } }
    : { error: { code: -32603, message: "Axo's cloud refused the conversation" } });
  await f.run("--no-redact");
  assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request", "axo.session.share"]);
  assert.equal(f.updates.at(-1)?.stage, "failed");
  assert.match(f.updates.at(-1)!.error!, /share limits.*referenced widgets/);
});

// A real 1x1 PNG, not a data URL. The fake daemon only ever receives the entry and block index.
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDy0AAAAASUVORK5CYII=";
const pixelBytes = Buffer.from(pixel, "base64");
const pixelRef = { asset: "sha256:" + createHash("sha256").update(pixelBytes).digest("hex"), name: "image.png", mimeType: "image/png", size: pixelBytes.length };
const pixelBlock = { type: "image", data: pixel, mimeType: "image/png" };
const thinkingAndImage = [{ id: "result1", type: "message", message: { role: "assistant", content: [
  { type: "thinking", thinking: `Recorded note: ${secret}`, thinkingSignature: "opaque-private" }, pixelBlock,
] } }];

for (const redacted of [true, false]) {
  test(`share preserves recorded reasoning and unchanged image bytes, redacted=${redacted}`, async t => {
    const f = await fixture(t, req => {
      if (req.method === "axo.elicitation.request") return { result: { id: askId, action: "accept" } };
      if (req.method === "axo.session.share.images.store") return { result: { images: [pixelRef] } };
      return { result: receipt };
    }, thinkingAndImage);
    await f.run(redacted ? "" : "--no-redact");
    assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request", "axo.session.share.images.store", "axo.session.share"]);
    assert.match(String(f.requests[0]!.params.message), /Recorded reasoning is included\. Image attachments: 1.*pixels and embedded metadata are not redacted/);
    assert.deepEqual(f.requests[1]!.params, { sessionId: askId, images: [{ entryId: "result1", index: 1 }] });
    const shared = f.requests[2]!.params.snapshot as SharedSnapshot;
    assert.deepEqual(shared.messages.map(m => m.role), ["thinking", "assistant"]);
    assert.equal(shared.messages[0]!.text.includes(secret), !redacted);
    assert.equal(shared.messages[1]!.text, "");
    assert.deepEqual(shared.messages[1]!.images, [pixelRef]);
    assert.equal(f.modelCalls() === 0, !redacted);
    assert.doesNotMatch(JSON.stringify(f.requests), /opaque-private|thinkingSignature|iVBORw/);
    assert.equal(f.updates.at(-1)?.stage, "shared");
  });
}

for (const redacted of [false, true]) {
  test(`long thinking splits losslessly at code-point boundaries in transcript order (redacted=${redacted})`, async t => {
    // A supplementary character straddles the first wire boundary. A user entry also owns
    // the ID that would otherwise be assigned to our first continuation piece.
    const words = "x".repeat(39_999) + "📚" + "y".repeat(41_000) + "\n ";
    const f = await fixture(t, () => assert.fail("dry run"), [
      { id: "thinking-part-1", type: "message", message: { role: "user", content: "hello" } },
      { id: "a", type: "message", message: { role: "assistant", content: [
        { type: "text", text: "before" }, { type: "thinking", thinking: words }, { type: "text", text: "after" },
      ] } },
    ]);
    await f.run(redacted ? "--dry-run" : "--dry-run --no-redact");
    const last = f.updates.at(-1)!;
    assert.equal(last.stage, "cancelled");
    const shared = JSON.parse(await readFile(join(f.directory, last.operationId + ".json"), "utf8")) as SharedSnapshot;
    assert.deepEqual(shared.messages.map(m => m.role), ["user", "assistant", "thinking", "thinking", "thinking", "assistant"]);
    assert.equal(new Set(shared.messages.map(m => m.id)).size, shared.messages.length);
    const pieces = shared.messages.slice(2, -1).map(m => m.text);
    assert.equal(pieces.join(""), words);
    assert.ok(pieces.every(text => text.length <= 40_000 && !/[\\uD800-\\uDFFF]/u.test(text)));
  });
}

test("a partial image store fails without publishing or looking up a receipt", async t => {
  const f = await fixture(t, r => r.method === "axo.elicitation.request" ? { result: { id: askId, action: "accept" } }
    : { result: { images: [] } }, thinkingAndImage);
  await f.run("--no-redact");
  assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request", "axo.session.share.images.store"]);
  assert.equal(f.updates.at(-1)?.stage, "failed");
  assert.match(f.updates.at(-1)!.error!, /image/i);
});

test("a dry run with inline images previews exact references without storing or asking", async t => {
  const f = await fixture(t, () => assert.fail("no IPC"), thinkingAndImage);
  await f.run("--no-redact --dry-run");
  const last = f.updates.at(-1)!;
  assert.equal(last.stage, "cancelled");
  const preview = JSON.parse(await readFile(join(f.directory, last.operationId + ".json"), "utf8")) as SharedSnapshot;
  assert.deepEqual(preview.messages[1]!.images, [pixelRef]);
  assert.ok(!JSON.stringify(preview).includes("entryId"));
});

const clip = { asset: "sha256:" + "a".repeat(64), name: "Contact " + secret + ".mov", mimeType: "video/quicktime", size: 314 };
const clipMarker = `[Attached file: ${clip.name} (application/octet-stream, 314 B) at C:\\private\\movie axo-asset:${clip.asset}]`;
const clipsAndImage = [
  { id: "u", type: "message", message: { role: "user", content: clipMarker } },
  { id: "r", type: "message", message: { role: "toolResult", toolName: "apps_run", toolCallId: "old", content: [
    { type: "text", text: "recording\n" + clipMarker }, pixelBlock,
  ] } },
];
const metadata = { images: [{ ...clip, mimeType: "application/octet-stream" }] };

for (const redacted of [true, false]) {
  for (const dry of [true, false]) {
    test(`mixed video share: redacted=${redacted}, dry-run=${dry}`, async t => {
      const f = await fixture(t, req => {
        if (req.method === "axo.elicitation.request") return { result: { id: askId, action: "accept" } };
        if (req.method === "axo.session.share") return { result: receipt };
        assert.equal(req.method, "axo.session.share.images.store");
        const selectors = req.params.images;
        const read = f.requests.length === 1;
        assert.deepEqual(selectors, read ? [{ entryId: "u", index: 0, asset: clip.asset }] : [{ entryId: "r", index: 1 }]);
        return { result: read ? metadata : { images: [pixelRef] } };
      }, clipsAndImage);
      await f.run([...(redacted ? [] : ["--no-redact"]), ...(dry ? ["--dry-run"] : [])].join(" "));
      assert.deepEqual(f.requests.map(r => r.method), ["axo.session.share.images.store",
        ...(dry ? [] : ["axo.elicitation.request", "axo.session.share.images.store", "axo.session.share"])]);
      const last = f.updates.at(-1);
      assert.ok(last);
      assert.equal(last.stage, dry ? "cancelled" : "shared");
      const preview: SharedSnapshot = JSON.parse(await readFile(join(f.directory, (dry ? last.operationId : receipt.shareId) + ".json"), "utf8"));
      assert.deepEqual(preview.messages.map(m => [m.role, m.text, m.tool?.output]), [["user", "", undefined], ["tool", "", "recording"]]);
      assert.deepEqual(preview.messages[1]?.images, [pixelRef]);
      for (const row of preview.messages) assert.deepEqual(row.videos, [{ ...clip, name: redacted ? "Contact [redacted:email]" : clip.name }]);
      assert.doesNotMatch(JSON.stringify(preview), /private\\\\movie|axo-asset:|octet-stream|iVBORw/);
      assert.equal(f.modelCalls() > 0, redacted);
      if (!dry) {
        const approval = String(f.requests[1]?.params.message);
        assert.match(approval, /Video attachments: 2.*frames, audio and embedded metadata are unchanged/);
        assert.ok(!approval.includes(clip.name));
        assert.deepEqual(f.requests.at(-1)?.params.snapshot, preview);
      }
    });
  }
}

test("unsupported user or tool movies fail visibly without IPC; assistant marker-like prose stays text", async t => {
  for (const [role, mime, filename] of [
    ["user", "video/x-custom", "foo.mp4"], ["toolResult", "application/octet-stream", "foo.MKv"],
    ["user", "application/octet-stream", "foo.avi"], ["toolResult", "application/octet-stream", "foo.OGV"],
  ]) {
    const marker = `[Attached file: ${filename} (${mime}, 314 B) at nowhere axo-asset:${clip.asset}]`;
    const f = await fixture(t, () => assert.fail("no RPC for unsupported media"), [
      { id: "r", type: "message", message: { role, toolName: "apps_run", content: marker } },
    ]);
    await f.run("--no-redact");
    assert.equal(f.updates.at(-1)?.stage, "failed");
    assert.match(f.updates.at(-1)?.error ?? "", /video format.*MP4, WebM or QuickTime/);
    assert.equal(f.requests.length, 0);
  }
  const prose = "[Attached file: foo.avi (application/octet-stream, 314 B) at nowhere axo-asset:" + clip.asset + "]";
  const f = await fixture(t, () => assert.fail("not a locator"), [
    { id: "a", type: "message", message: { role: "assistant", content: prose } },
  ]);
  await f.run("--no-redact --dry-run");
  const last = f.updates.at(-1);
  assert.ok(last);
  assert.equal(last.stage, "cancelled");
  const preview: SharedSnapshot = JSON.parse(await readFile(join(f.directory, last.operationId + ".json"), "utf8"));
  assert.equal(preview.messages[0]?.text, prose);
  assert.equal(preview.messages[0]?.videos, undefined);
});

test("without a redactor media is neither dropped nor staged as a fallback", async t => {
  const f = await fixture(t, () => ({ result: metadata }), clipsAndImage, false);
  await f.run("");
  assert.deepEqual(f.requests.map(r => r.method), ["axo.session.share.images.store"]);
  assert.deepEqual(f.requests[0]?.params.images, [{ entryId: "u", index: 0, asset: clip.asset }]);
  assert.equal(f.updates.at(-1)?.stage, "failed");
  assert.match(f.updates.at(-1)?.error ?? "", /Redaction needs/);
});

test("an ambiguous publish is looked up, never replayed, including after restart", async t => {
  let committed = false;
  const f = await fixture(t, req => req.method === "axo.elicitation.request" ? { result: { id: askId, action: "accept" } }
    : req.method === "axo.session.share" ? { error: { code: -32603, message: secret } }
    : { result: committed ? receipt : null });
  await f.run("--no-redact");
  assert.equal(f.updates.at(-1)!.stage, "uncertain");
  committed = true;
  const ctx = { ...f.ctx, sessionManager: { getBranch: () => f.updates.map(data => ({ type: "custom", customType: SHARE_STATUS, data })) } } as unknown as ExtensionCommandContext;
  await resumeShareStatus(f.pi, ctx, f.socket, new AbortController().signal);
  await resumeShareStatus(f.pi, ctx, f.socket, new AbortController().signal);
  assert.deepEqual(f.requests.map(r => r.method), ["axo.elicitation.request", "axo.session.share", "axo.session.share.lookup", "axo.session.share.lookup"]);
  assert.deepEqual(f.requests[2]?.params, { publicationId: f.updates[0]!.operationId });
  assert.deepEqual(f.requests[2], f.requests[3]);
  assert.equal(f.updates.at(-1)?.url, receipt.url);
  assert.ok(!JSON.stringify(f.updates).includes(secret));
});
