import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

for (const width of [1200, 375]) test(`Chat info shows full live agent metadata without overflow at ${width}px`, {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const id = sid(1), blankId = sid(2);
  const session = listed(id, "Cloud metadata review", 1);
  session.metadata.agent = "pi";
  session.metadata.pi = { model: { provider: "axo-auto", id: "automodel", name: "Auto" }, thinkingLevel: "high" };
  const sessions = [session, listed(blankId, "No metadata", 1)];
  const cloud = await startCloud(new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: "Review the info card" })]])), sessions, {
    hosts: [{ hostId, hostGeneration: sid(99), label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: now }],
  });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const base = `${app.appUrl}/__tests__/chat/${hostId}`;
    await page.goto(`${base}/${id}`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Chat info", exact: true }).click();
    const info = page.getByRole("complementary", { name: "Chat info", exact: true });
    const fact = label => info.locator(".facts > div").filter({ has: page.locator("dt").getByText(label, { exact: true }) });
    // The dt selector is exact even when the Agent ID row contains its copy action.
    await info.waitFor();
    assert.equal(await fact("Purpose").count(), 0);
    assert.equal(await fact("Current status").count(), 0);
    assert.equal(await fact("Host").locator("dd").textContent(), "Axo Cloud, online");
    assert.equal(await fact("Mac").count(), 0);
    assert.equal(await fact("Agent").locator("dd").textContent(), "Pi");
    const agentId = `axo_cloud:${id}`;
    await info.getByText(agentId, { exact: true }).waitFor();
    // Exercise the real Clipboard API rather than replacing the button's implementation.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await info.getByRole("button", { name: "Copy Agent ID", exact: true }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), agentId);
    await info.getByRole("status").getByText("Copied", { exact: true }).waitFor();
    const purpose = "Review all managed-agent metadata with full descriptions and preserve a compact, readable info card. ".repeat(3).slice(0, 200);
    const statusText = "Checking live WebSocket updates, cloud routing, copy actions and narrow screen wrapping without truncation. ".repeat(3).slice(0, 200);
    cloud.status(id, "working");
    cloud.metadata(id, { purpose, statusText, pi: { ...session.metadata.pi,
      actualModel: { provider: "openai", accountId: sid(102), accountLabel: "Work", id: "gpt-5", thinking: "high" } } });
    await fact("Purpose").getByText(purpose, { exact: true }).waitFor();
    await fact("Current status").getByText(statusText, { exact: true }).waitFor();
    await fact("Status").getByText("Working", { exact: true }).waitFor();
    await fact("Model").getByText("Auto · High · OpenAI · Work · gpt-5", { exact: true }).waitFor();
    const checkWrapping = async () => {
      assert.ok(await info.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      for (const label of ["Purpose", "Current status"]) {
        assert.ok(await fact(label).locator("dd").evaluate(el => {
          const style = getComputedStyle(el);
          return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
            && style.whiteSpace === "pre-wrap" && style.webkitLineClamp === "none";
        }), `${label} stays fully visible`);
      }
    };
    await checkWrapping();
    const screenshots = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? join(tmpdir(), "axo-chat-info");
    mkdirSync(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, `chat-info-${width}.png`) });
    await info.getByRole("button", { name: "Copy Agent ID", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(screenshots, `chat-info-identity-${width}.png`) });
    cloud.metadata(id, { pi: { ...sessions[0].metadata.pi,
      actualModel: { ...sessions[0].metadata.pi.actualModel, accountLabel: "Team", id: "gpt-5.1" } } });
    await fact("Model").getByText("Auto · High · OpenAI · Team · gpt-5.1", { exact: true }).waitFor();
    const nextStatus = "Deploying the verified web release and checking production assets.";
    cloud.metadata(id, { statusText: nextStatus });
    await fact("Current status").getByText(nextStatus, { exact: true }).waitFor();
    assert.equal(await info.getByText(statusText, { exact: true }).count(), 0);
    cloud.metadata(id, { purpose: "p".repeat(200), statusText: "s".repeat(200) });
    await fact("Current status").getByText("s".repeat(200), { exact: true }).waitFor();
    await checkWrapping();
    cloud.metadata(id, { purpose: undefined });
    await fact("Purpose").waitFor({ state: "hidden" });
    assert.equal(await fact("Current status").count(), 1);
    cloud.metadata(id, { statusText: undefined });
    await fact("Current status").waitFor({ state: "hidden" });
    cloud.metadata(id, { purpose: " ", statusText: "\n" });
    assert.equal(await fact("Purpose").count(), 0);
    assert.equal(await fact("Current status").count(), 0);
    await page.goto(`${base}/${blankId}`, { waitUntil: "networkidle" });
    if (!(await info.isVisible())) await page.getByRole("button", { name: "Chat info", exact: true }).click();
    assert.equal(await fact("Purpose").count(), 0);
    assert.equal(await fact("Current status").count(), 0);
    await info.getByText(`axo_cloud:${blankId}`, { exact: true }).waitFor();
    assert.equal(await info.getByText("Copied", { exact: true }).count(), 0, "copy feedback resets for another agent");
    // Clipboard failures leave the selectable ID visible and report an honest failure.
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } }));
    await info.getByRole("button", { name: "Copy Agent ID", exact: true }).click();
    await info.getByRole("status").getByText("Copy unavailable. Select the ID to copy it.", { exact: true }).waitFor();
  } finally { await app.close(); }
});
