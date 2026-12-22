import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("working sessions show elapsed working duration (not stuck on now) and idle sessions show elapsed idle duration across workspace, sessions directory, sidebar, and chat info", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test",
  timeout: 60_000,
}, async () => {
  const fixedNow = Date.parse("2026-10-27T12:00:00.000Z");
  const twelveMinAgo = new Date(fixedNow - 12 * 60_000).toISOString();
  const threeHoursAgo = new Date(fixedNow - 3 * 3_600_000).toISOString();
  const freshMessageSec = Math.floor((fixedNow - 5_000) / 1000);
  const twoHoursAgoSec = Math.floor((fixedNow - 2 * 3_600_000) / 1000);

  const workingId = sid(1);
  const idleId = sid(2);
  const legacyId = sid(3);
  const projectId = sid(90);

  const workingRow = {
    ...listed(workingId, "Cinex Apple 53", 1),
    status: "working",
    statusChangedAt: twelveMinAgo,
    metadata: { ...listed(workingId, "Cinex Apple 53", 1).metadata, lastMessageAt: freshMessageSec },
  };
  const idleRow = {
    ...listed(idleId, "Idle Worker", 1),
    status: "ready",
    statusChangedAt: threeHoursAgo,
    metadata: { ...listed(idleId, "Idle Worker", 1).metadata, lastMessageAt: freshMessageSec },
  };
  const legacyRow = {
    ...listed(legacyId, "Legacy Idle", 1),
    status: "ready",
    metadata: { ...listed(legacyId, "Legacy Idle", 1).metadata, lastMessageAt: twoHoursAgoSec },
  };

  const sessions = [workingRow, idleRow, legacyRow];
  const transcripts = new Map([
    [workingId, [record(1, { role: "user", content: "Build release" })]],
    [idleId, [record(1, { role: "user", content: "Done task" })]],
    [legacyId, [record(1, { role: "user", content: "Older task" })]],
  ]);
  const projects = [{
    id: projectId,
    name: "Cinex",
    icon: "orbit",
    instructions: "",
    pinned: true,
    archived: false,
    sessions: [
      { hostId, sessionId: workingId },
      { hostId, sessionId: idleId },
    ],
  }];

  const cloud = await startCloud(transcripts, sessions, { projects });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1400, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8_000);
    await page.clock.install({ time: fixedNow });

    // Open the working project session so the Project Workspace rail is visible alongside the sidebar.
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${workingId}`, { waitUntil: "networkidle" });

    const workspace = page.getByRole("complementary", { name: "Workspace" });
    await workspace.waitFor();

    // 1. Project Workspace: working session shows 12m (Working for 12m) even though lastMessageAt was 5s ago!
    const workingMember = workspace.locator(".project-member").filter({ hasText: "Cinex Apple 53" });
    await workingMember.locator('time[title="Working for 12m"]').getByText("12m", { exact: true }).waitFor();
    await workingMember.locator('.session-spinner[title="Working for 12m"]').waitFor();

    // 2. Project Workspace: idle session shows 3h (Idle for 3h) from statusChangedAt!
    const idleMember = workspace.locator(".project-member").filter({ hasText: "Idle Worker" });
    await idleMember.locator('time[title="Idle for 3h"]').getByText("3h", { exact: true }).waitFor();

    // 3. Left sidebar: non-project legacy idle session falls back to lastMessageAt (2h) with Idle tooltip!
    const nav = page.getByRole("navigation", { name: "Chats" });
    const legacySidebarRow = nav.locator(".chat-row").filter({ hasText: "Legacy Idle" });
    await legacySidebarRow.locator('.chat-row-age[title="Idle for 2h"]').getByText("2h", { exact: true }).waitFor();

    // 4. Advance clock by 60s without any new WS frame: working duration ticks live 12m -> 13m!
    await page.clock.fastForward(60_000);
    await workingMember.locator('time[title="Working for 13m"]').getByText("13m", { exact: true }).waitFor();

    // 5. Chat Info shows "Working for" -> "13m".
    await page.getByRole("button", { name: "Chat info", exact: true }).click();
    const info = page.getByRole("complementary", { name: "Chat info", exact: true });
    await info.waitFor();
    const workingFact = info.locator(".facts > div").filter({ has: page.locator("dt").getByText("Working for", { exact: true }) });
    await workingFact.locator("dd").getByText("13m", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close chat info", exact: true }).click();

    // 6. Sessions directory shows working 13m and idle 3h / 2h cleanly.
    await nav.getByRole("link", { name: "Sessions" }).click();
    const directory = page.getByRole("region", { name: "All sessions" });
    await directory.waitFor();
    await directory.getByRole("combobox", { name: "Project" }).selectOption("all");
    const dirWorkingRow = directory.locator(".sessions-row").filter({ hasText: "Cinex Apple 53" });
    await dirWorkingRow.locator('.sessions-time[title="Working for 13m"]').getByText("13m", { exact: true }).waitFor();
    const dirIdleRow = directory.locator(".sessions-row").filter({ hasText: "Idle Worker" });
    await dirIdleRow.locator('.sessions-time[title="Idle for 3h"]').getByText("3h", { exact: true }).waitFor();

    // 7. Transition Cinex Apple 53 from working -> ready at the current fake clock time:
    //    time resets to "now" (Idle for <1m) and advances to 2m (Idle for 2m) as time passes!
    const settledIso = new Date(fixedNow + 60_000).toISOString();
    cloud.status(workingId, "ready", settledIso);
    await dirWorkingRow.locator('.sessions-time[title="Idle for <1m"]').getByText("now", { exact: true }).waitFor();

    await page.clock.fastForward(2 * 60_000);
    await dirWorkingRow.locator('.sessions-time[title="Idle for 2m"]').getByText("2m", { exact: true }).waitFor();
  } finally {
    await app.close();
  }
});
