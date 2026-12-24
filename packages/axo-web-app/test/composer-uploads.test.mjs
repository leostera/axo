import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeVoiceRecording, voiceRecordingLimit } from "../src/chat/voice-recording.ts";
import { chromePath, hostId, listed, now, PIXEL, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

// Sparse files exercise the real wire thresholds without allocating fixture-sized JS buffers.
async function sparse(dir, name, size) {
  const path = join(dir, name);
  const file = await open(path, "wx");
  try { await file.truncate(size); } finally { await file.close(); }
  return path;
}

test("composer: single PUT through 100 MiB; larger videos resume only missing parts and block send on mismatch", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH", timeout: 120_000,
}, async () => {
  const id = sid(1);
  const cloud = await startCloud(new Map([[id, []]]), [listed(id, "Uploads", 1)]);
  const dir = await mkdtemp(join(tmpdir(), "axo-picked-files-"));
  const limit = 100 * 1024 ** 2;
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`, { waitUntil: "networkidle" });
    const picker = page.locator('input[type=file]').first();
    const send = page.getByRole("button", { name: "Send", exact: true });
    // Files picked before the chat is selected have nowhere to go; wait as a person would.
    const field = page.getByRole("textbox", { name: "Message", exact: true });
    await field.waitFor();
    while (!await field.isEnabled()) await page.waitForTimeout(50);
    await picker.setInputFiles(await sparse(dir, "too-big.mp4", 5 * 1024 ** 3 + 1));
    await page.getByText("Files can be at most 5 GiB.", { exact: true }).waitFor();
    assert.equal(await send.isEnabled(), false);
    assert.deepEqual(cloud.uploads.calls, []);
    await page.getByRole("button", { name: "Remove too-big.mp4" }).click();

    await picker.setInputFiles(await sparse(dir, "clip.mp4", limit));
    await page.locator(".composer-file.ready").waitFor();
    assert.deepEqual(cloud.uploads.calls, ["PUT asset"]);

    // The server stored part 2 but the client didn't get its acknowledgement.
    cloud.uploads.failPartOnce(2);
    await picker.setInputFiles(await sparse(dir, "recording.mp4", limit + 1));
    await page.getByText("Upload interrupted.", { exact: true }).waitFor();
    assert.equal(await send.isEnabled(), false);
    const [completed] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/complete")),
      page.getByRole("button", { name: "Retry recording.mp4" }).click(),
    ]);
    assert.equal(completed.status(), 201);
    await page.locator(".composer-file.ready").filter({ hasText: "recording.mp4" }).waitFor();
    const calls = cloud.uploads.calls.map(call => call.replace(/uploads\/[\w-]+/, "uploads/id"));
    assert.deepEqual(calls.slice(1), ["POST uploads", "PUT uploads/id/parts/1", "PUT uploads/id/parts/2", "GET uploads/id", "PUT uploads/id/parts/3", "PUT uploads/id/parts/4", "POST uploads/id/complete"]);
    const replay = await page.request.post(completed.url());
    assert.equal(replay.status(), 200);
    assert.deepEqual(await replay.json(), await completed.json());
    await send.click();
    await page.waitForFunction(() => document.querySelectorAll(".composer-file").length === 0);
    assert.deepEqual(cloud.prompts[0].attachments.map(({ name, size, mimeType }) => ({ name, size, mimeType })), [
      { name: "clip.mp4", size: limit, mimeType: "application/octet-stream" },
      { name: "recording.mp4", size: limit + 1, mimeType: "application/octet-stream" },
    ]);

    cloud.uploads.corruptOnce();
    await picker.setInputFiles(await sparse(dir, "broken.mp4", limit + 2));
    await page.getByText("The uploaded bytes don't match this file. Try again.", { exact: true }).waitFor();
    assert.equal(await send.isEnabled(), false);
    assert.equal(cloud.prompts.length, 1);

    await page.getByRole("button", { name: "Remove broken.mp4" }).click();
    await page.route("**/api/v1/account/assets/*", route => route.fulfill({ status: 413, json: { code: "quota" } }));
    await picker.setInputFiles(await sparse(dir, "full.txt", 1));
    await page.getByText("Your account has reached its file limit. Remove an unused asset and try again.", { exact: true }).waitFor();
    assert.equal(await send.isEnabled(), false);
  } finally {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("voice messages preview the local WAV and fetch an account recording only on play", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH", timeout: 45_000,
}, async () => {
  const id = sid(1);
  const wav = Buffer.from(await encodeVoiceRecording(new Float32Array(16_000)).arrayBuffer());
  const hex = createHash("sha256").update(wav).digest("hex");
  const line = name => `[Attached file: ${name} (application/octet-stream, 31 KB) at /tmp/${name} axo-asset:sha256:${hex}]`;
  const text = ["Check the release", line("voice-message.wav"), line("example.wav")].join("\n\n");
  const records = [record(1, { role: "user", content: [{ type: "text", text }] })];
  const cloud = await startCloud(new Map([[id, records]]), [listed(id, "Voice test", 1)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => {
      window.revoked = [];
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { window.revoked.push(url); revoke(url); };
    });
    let reads = 0;
    await page.route("**/api/v1/account/assets/" + hex, route => {
      if (route.request().method() !== "GET") return route.continue();
      reads++;
      const body = reads === 1 ? Buffer.from("invalid") : reads === 2 ? Buffer.alloc(voiceRecordingLimit + 1) : wav;
      return route.fulfill({ contentType: "application/octet-stream", body });
    });
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`, { waitUntil: "networkidle" });
    await page.getByText("Check the release", { exact: true }).waitFor();
    await page.getByRole("link", { name: "example.wav" }).waitFor();
    const play = page.getByRole("button", { name: "Play voice message" });
    await play.waitFor();
    await page.locator("input[type=file]").first().setInputFiles({ name: "voice-message.wav", mimeType: "audio/wav", buffer: wav });
    await page.locator(".composer-file.ready audio").waitFor();
    await page.waitForFunction(() => document.querySelector(".composer-file audio")?.duration === 1);
    const preview = page.getByLabel("Voice message preview");
    assert.equal(await preview.evaluate(audio => audio.paused), true);
    const src = await preview.evaluate(audio => audio.src);
    await page.getByRole("button", { name: "Remove voice-message.wav" }).click();
    await page.waitForFunction(url => window.revoked.includes(url), src);
    assert.equal(reads, 0);

    await play.click();
    const retry = page.getByRole("button", { name: "Retry voice message" });
    await retry.click();
    await retry.waitFor();
    assert.equal(reads, 2, "invalid and oversized WAVs are refused");
    assert.equal(await page.locator(".voice-message audio").count(), 0);
    await retry.click();
    await page.waitForFunction(() => document.querySelector(".voice-message audio")?.currentTime > 0);
    assert.equal(reads, 3);
    const remote = await page.locator(".voice-message audio").evaluate(audio => audio.src);
    assert.ok(remote.startsWith("blob:"));
    assert.equal(await page.getByLabel("Download voice message").getAttribute("download"), "voice-message.wav");
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.waitForFunction(url => window.revoked.includes(url), remote);
  } finally {
    await app.close();
  }
});

test("cloud attachments: composer uploads to Cloud, asset-ref images render, and axo://assets file/voice lines work", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH", timeout: 45_000,
}, async () => {
  const id = sid(1);
  const cloudHostId = "2e2e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  const wav = Buffer.from(await encodeVoiceRecording(new Float32Array(16_000)).arrayBuffer());
  const wavHex = createHash("sha256").update(wav).digest("hex");
  const imgHex = "a5".repeat(32);
  const pdfHex = "b6".repeat(32);
  const text = [
    "Review these cloud files",
    `[Attached image: board.png at axo://assets/${imgHex} axo-asset:sha256:${imgHex}]`,
    `[Attached file: spec.pdf (application/pdf, 12 KB) at axo://assets/${pdfHex} axo-asset:sha256:${pdfHex}]`,
    `[Attached file: voice-message.wav (application/octet-stream, 31 KB) at axo://assets/${wavHex} axo-asset:sha256:${wavHex}]`,
  ].join("\n\n");
  const records = [record(1, {
    role: "user",
    content: [
      { type: "text", text },
      { type: "image", asset: `sha256:${imgHex}`, mimeType: "image/png", name: "board.png", size: 70 },
    ],
  })];
  const cloud = await startCloud(
    new Map([[id, records]]),
    [{ ...listed(id, "Cloud uploads", 1), hostId: cloudHostId }],
    { hosts: [{ hostId: cloudHostId, hostGeneration: "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230", label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: now }] },
  );
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    page.setDefaultTimeout(8000);
    await page.route(`**/api/v1/account/assets/${wavHex}`, route => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ contentType: "application/octet-stream", body: wav });
    });
    await page.goto(`${app.appUrl}/__tests__/chat/${cloudHostId}/${id}`, { waitUntil: "networkidle" });
    await page.getByText("Review these cloud files", { exact: true }).waitFor();

    // Asset-referenced image block renders via the account asset URL (never "[Image attachment]").
    assert.equal(await page.getByText("[Image attachment]").count(), 0);
    const img = page.locator(`.message-images img[src="/api/v1/account/assets/${imgHex}"]`);
    await img.waitFor();
    await page.waitForFunction(hex => {
      const el = document.querySelector(`.message-images img[src="/api/v1/account/assets/${hex}"]`);
      return Boolean(el && el.complete && el.naturalWidth > 0);
    }, imgHex);

    // ATTACHED_FILE with axo://assets/<hex> renders a download link.
    const link = page.getByRole("link", { name: "spec.pdf" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), `/api/v1/account/assets/${pdfHex}`);
    assert.equal(await link.getAttribute("download"), "spec.pdf");

    // Voice attachment with axo://assets/<hex> still plays via VoiceMessage.
    const play = page.getByRole("button", { name: "Play voice message" });
    await play.click();
    await page.waitForFunction(() => document.querySelector(".voice-message audio")?.currentTime > 0);
    assert.equal(await page.getByLabel("Download voice message").getAttribute("download"), "voice-message.wav");

    // Composer upload-to-Cloud flow uploads the asset and delivers attachments to the Cloud host.
    const field = page.getByRole("textbox", { name: "Message", exact: true });
    await field.waitFor();
    while (!await field.isEnabled()) await page.waitForTimeout(50);
    await page.locator("input[type=file]").first().setInputFiles({
      name: "diagram.png",
      mimeType: "image/png",
      buffer: Buffer.from(PIXEL, "base64"),
    });
    await page.locator(".composer-file.ready").filter({ hasText: "diagram.png" }).waitFor();
    await field.fill("Analyze this diagram");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".composer-file").length === 0);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].target.hostId, cloudHostId);
    assert.equal(cloud.prompts[0].attachments.length, 1);
    assert.equal(cloud.prompts[0].attachments[0].name, "diagram.png");
    assert.equal(cloud.prompts[0].attachments[0].mimeType, "image/png");
    assert.match(cloud.prompts[0].attachments[0].asset, /^sha256:[0-9a-f]{64}$/);
  } finally {
    await app.close();
  }
});
