import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("sidebar actions target the clicked chat on its own computer", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const desk = { hostId, hostGeneration: sid(100) };
  const server = { hostId: sid(101), hostGeneration: sid(102) };
  const hosts = [
    { ...desk, label: "Desk Mac", hostKind: "macos", online: true, lastSeenAt: now },
    { ...server, label: "Starbase", hostKind: "linux", online: true, lastSeenAt: now },
  ];
  const sessions = [
    listed(sid(1), "Current", 1),
    { ...listed(sid(2), "Replay", 1), hostId: server.hostId },
    { ...listed(sid(3), "Build", 1), hostId: server.hostId },
    { ...listed(sid(4), "Old work", 1), hostId: server.hostId },
  ];
  const transcripts = new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: row.metadata.name })]]));
  const cloud = await startCloud(transcripts, sessions, { hosts });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 800 } });
    // Only mock the menu's commands. The fixture still serves live histories and host listings.
    const commands = new EventEmitter();
    await page.routeWebSocket(/\/api\/v1\/account\/client\b/, socket => {
      const upstream = socket.connectToServer();
      socket.onMessage(raw => {
        const call = JSON.parse(raw);
        if (call.method !== "axo.client.command") return upstream.send(raw);
        const { method, params } = call.params;
        let result;
        if (method === "axo.remote.session.fork.plan") {
          result = { sourceAgent: "pi", historyFormat: "pi/3", decision: { kind: "keep", agent: "pi" } };
        } else if (method === "axo.remote.session.restart") {
          result = { restarted: true };
        } else if (method === "axo.remote.session.close") {
          const row = sessions.findIndex(session => session.sessionId === params.sessionId);
          if (row >= 0) sessions.splice(row, 1);
          result = { closed: true, sessionId: params.sessionId };
        } else return upstream.send(raw);
        commands.emit("request", method, params);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      });
    });
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${sid(1)}`, { waitUntil: "networkidle" });
    const row = title => page.locator(".chat-row").filter({ hasText: title });
    const action = async (title, name) => {
      await row("Current").click();
      await row(title).click({ button: "right" });
      await page.getByRole("menuitem", { name }).click();
    };

    const hostPickerButton = page.locator(".host-picker-button");
    await hostPickerButton.locator('svg[data-icon="chevronDown"]').waitFor();
    assert.equal(await hostPickerButton.locator('svg[data-icon="arrowDown"]').count(), 0);

    await row("Current").click();
    await row("Replay").click({ button: "right" });
    const forkItem = page.getByRole("menuitem", { name: /^Fork/ });
    assert.equal(await forkItem.locator('svg[data-icon="branch"]').count(), 1);
    assert.equal(await forkItem.locator('svg[data-icon="fork"]').count(), 0);
    await forkItem.click();
    const plan = once(commands, "request");
    await page.getByRole("dialog").getByRole("button", { name: /Desk Mac/ }).click();
    await page.getByText("Continue with Pi.", { exact: true }).waitFor();
    assert.deepEqual(await plan, ["axo.remote.session.fork.plan", {
      target: desk, sourceHostId: server.hostId, sessionId: sid(2), epoch: 1, head: 1,
    }]);
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    await action("Build", /^Restart/);
    const restart = once(commands, "request");
    await page.getByRole("button", { name: "Restart", exact: true }).click();
    assert.deepEqual(await restart, ["axo.remote.session.restart", { target: server, sessionId: sid(3) }]);

    await action("Old work", /^Archive/);
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await row("Old work").hover();
    await page.getByRole("button", { name: "Archive Old work" }).click();
    await page.getByRole("dialog", { name: /Archive .*Old work/ }).waitFor();
    assert.equal(await page.locator('.chat-row[aria-current="page"] .chat-row-name').textContent(), "Current");
    assert.equal(sessions.length, 4);
    const archive = once(commands, "request");
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    assert.deepEqual(await archive, ["axo.remote.session.close", { target: server, sessionId: sid(4) }]);
    await row("Old work").waitFor({ state: "hidden" });
    await row("Current").waitFor();
  } finally { await app.close(); }
});
