import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeVoiceRecording, voiceRecordingLimit } from "../src/chat/voice-recording.ts";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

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
