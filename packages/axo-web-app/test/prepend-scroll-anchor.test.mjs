import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, sleep, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to a Chrome/Chromium executable to run this browser test",
  timeout: 120_000,
};

function makeMultiPageTranscript(count) {
  const lines = [];
  for (let i = 1; i <= count; i++) {
    lines.push(record(i, i % 2
      ? { role: "user", content: [{ type: "text", text: `Prompt #${i}: checking transcript scroll anchor behavior.` }] }
      : {
        role: "assistant",
        timestamp: 1_700_000_000_000 + i * 1000,
        content: [{ type: "text", text: `Reply #${i}: detailed explanation paragraph one for cursor ${i}.\n\nSecond paragraph for cursor ${i} so each message has realistic vertical height.` }],
      }));
  }
  return lines;
}

/** Measures the first visible non-note row inside the transcript viewport and its top offset relative to the scroller. */
async function measureTopVisibleRow(page) {
  return page.getByTestId("transcript").evaluate(scroller => {
    const scrollerRect = scroller.getBoundingClientRect();
    const column = scroller.firstElementChild;
    for (const child of Array.from(column.children)) {
      if (child.classList.contains("history-note")) continue;
      const box = child.getBoundingClientRect();
      if (box.height > 0 && box.bottom > scrollerRect.top) {
        return {
          rowId: child.getAttribute("data-row-id"),
          record: child.getAttribute("data-record"),
          offset: box.top - scrollerRect.top,
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          text: child.textContent?.slice(0, 48) ?? "",
        };
      }
    }
    return null;
  });
}

/** Measures a specific row's current top offset relative to the scroller by `data-row-id`. */
async function measureRowOffset(page, rowId) {
  return page.getByTestId("transcript").evaluate((scroller, id) => {
    const scrollerRect = scroller.getBoundingClientRect();
    const column = scroller.firstElementChild;
    const target = Array.from(column.children).find(child => child.getAttribute("data-row-id") === id);
    if (!target) return null;
    const box = target.getBoundingClientRect();
    return {
      offset: box.top - scrollerRect.top,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
    };
  }, rowId);
}

/** Scrolls the transcript upward toward the top in realistic wheel steps until `scrollTop <= targetTop`. */
async function scrollUpTo(page, targetTop) {
  const transcript = page.getByTestId("transcript");
  const box = await transcript.boundingBox();
  assert.ok(box, "transcript must be visible");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 60; i++) {
    const top = await transcript.evaluate(el => el.scrollTop);
    if (top <= targetTop) return top;
    const step = Math.min(360, Math.max(80, top - targetTop));
    await page.mouse.wheel(0, -step);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  return transcript.evaluate(el => el.scrollTop);
}

for (const [label, viewport] of [
  ["desktop", { width: 1200, height: 860 }],
  ["mobile", { width: 390, height: 844 }],
]) {
  test(`multi-page prepend keeps reading position pixel-locked without cascading (${label})`, browserOptions, async () => {
    const chatId = sid(1);
    const otherId = sid(2);
    // 170 records => initial page 1 (151..170), page 2 (101..150), page 3 (51..100), page 4 (1..50).
    const history = makeMultiPageTranscript(170);
    const cloud = await startCloud(
      new Map([[chatId, history], [otherId, makeMultiPageTranscript(6)]]),
      [listed(chatId, "Long History", history.length), listed(otherId, "Other", 6)],
    );
    let app;
    try {
      app = await startApp(cloud);
      const page = await app.browser.newPage({ viewport });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));

      await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatId}`, { waitUntil: "domcontentloaded" });
      await page.getByText("Reply #170:", { exact: false }).waitFor({ timeout: 20_000 });
      await page.waitForFunction(() => {
        const el = document.querySelector("[data-testid=transcript]");
        return el && el.scrollHeight > el.clientHeight + 200 && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
      });
      assert.equal(cloud.olderCalls.length, 0, "no older pages fetched while at bottom");

      // Hold the first older-page response so we can observe the exact pre-load top row right as
      // the reader reaches the top of page 1 (even if they continue scrolling to scrollTop = 0).
      cloud.holdReplies("axo.client.session.older");
      await scrollUpTo(page, 250);
      await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
      assert.equal(cloud.olderCalls.length, 1, "exactly one older-page request fired");
      assert.equal(cloud.olderCalls[0].before, 151);

      // Reader keeps scrolling all the way to the top while page 2 is still in flight.
      await scrollUpTo(page, 0);
      const beforePage2 = await measureTopVisibleRow(page);
      assert.ok(beforePage2?.rowId, "captured visible anchor before page 2 commits");
      assert.equal(beforePage2.record, "151", `expected page 1 top record 151, got ${JSON.stringify(beforePage2)}`);

      // Release page 2 (101..150) and wait for it to commit.
      cloud.releaseReplies("axo.client.session.older");
      await page.getByText("Prompt #101:", { exact: false }).waitFor({ timeout: 10_000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await sleep(150);

      // Anchor must remain pixel-locked on record 151 (NOT jumped to Prompt #101!) and must NOT cascade.
      const afterPage2 = await measureRowOffset(page, beforePage2.rowId);
      assert.ok(afterPage2, "anchor row still mounted after page 2 prepend");
      assert.ok(
        Math.abs(afterPage2.offset - beforePage2.offset) <= 3,
        `page 2 anchor drifted: before=${beforePage2.offset}, after=${afterPage2.offset}, scrollTop=${afterPage2.scrollTop}`,
      );
      assert.ok(afterPage2.scrollTop > 1000, `scrollTop should have shifted down by page 2 height, got ${afterPage2.scrollTop}`);
      assert.equal(cloud.olderCalls.length, 1, "must NOT cascade-load page 3 automatically");
      assert.equal(await page.getByText("Prompt #51:", { exact: false }).count(), 0, "page 3 must not be loaded yet");

      // Scroll up a second time to the top of page 2 to trigger page 3 (51..100).
      cloud.holdReplies("axo.client.session.older");
      await scrollUpTo(page, 180);
      await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
      assert.equal(cloud.olderCalls.length, 2, "second upward scroll triggers page 3");
      assert.equal(cloud.olderCalls[1].before, 101);

      const beforePage3 = await measureTopVisibleRow(page);
      assert.ok(beforePage3?.rowId, "captured visible anchor before page 3 commits");

      cloud.releaseReplies("axo.client.session.older");
      await page.getByText("Prompt #51:", { exact: false }).waitFor({ timeout: 10_000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await sleep(150);

      const afterPage3 = await measureRowOffset(page, beforePage3.rowId);
      assert.ok(afterPage3, "anchor row still mounted after page 3 prepend");
      assert.ok(
        Math.abs(afterPage3.offset - beforePage3.offset) <= 3,
        `page 3 anchor drifted: before=${beforePage3.offset}, after=${afterPage3.offset}, scrollTop=${afterPage3.scrollTop}`,
      );
      assert.equal(cloud.olderCalls.length, 2, "must NOT cascade-load page 4 automatically");

      // Scroll up a third time to load the earliest page (1..50), where "Load earlier messages" unmounts.
      cloud.holdReplies("axo.client.session.older");
      await scrollUpTo(page, 120);
      await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
      assert.equal(cloud.olderCalls.length, 3, "third upward scroll triggers page 4");
      assert.equal(cloud.olderCalls[2].before, 51);

      const beforePage4 = await measureTopVisibleRow(page);
      assert.ok(beforePage4?.rowId, "captured visible anchor before page 4 commits");

      cloud.releaseReplies("axo.client.session.older");
      await page.getByText("Prompt #1:", { exact: false }).waitFor({ timeout: 10_000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await sleep(150);

      const afterPage4 = await measureRowOffset(page, beforePage4.rowId);
      assert.ok(afterPage4, "anchor row still mounted after page 4 prepend");
      assert.ok(
        Math.abs(afterPage4.offset - beforePage4.offset) <= 3,
        `page 4 anchor drifted when history-note unmounted: before=${beforePage4.offset}, after=${afterPage4.offset}`,
      );
      assert.equal(cloud.olderCalls.length, 3, "no extra older requests after reaching message #1");

      // Desktop-only bonus: switch to another session and back so tailWindow hides older local rows,
      // then scroll up and verify local revealOlder() also stays pixel-locked with no network call.
      if (label === "desktop") {
        await page.getByText("Other", { exact: true }).click();
        await page.getByText("Reply #6:", { exact: false }).waitFor({ timeout: 10_000 });
        await page.getByText("Long History", { exact: true }).click();
        await page.getByText("Reply #170:", { exact: false }).waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => {
          const el = document.querySelector("[data-testid=transcript]");
          return el && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
        });

        // Scroll partway up (just above the 400px threshold), capture top visible row, then cross into local revealOlder.
        await scrollUpTo(page, 450);
        const beforeReveal = await measureTopVisibleRow(page);
        assert.ok(beforeReveal?.rowId, "captured anchor before local revealOlder");
        await page.getByTestId("transcript").evaluate(el => { el.scrollTop = 100; });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await sleep(150);

        const afterReveal = await measureRowOffset(page, beforeReveal.rowId);
        assert.ok(afterReveal, "anchor row still mounted after local revealOlder");
        // Expected offset moved down by the exact manual scroll delta (450 -> 100 = +350px) while local prepended rows are compensated!
        const expectedOffset = beforeReveal.offset + (beforeReveal.scrollTop - 100);
        assert.ok(
          Math.abs(afterReveal.offset - expectedOffset) <= 4,
          `local revealOlder anchor drifted: expected=${expectedOffset}, actual=${afterReveal.offset}, scrollTop=${afterReveal.scrollTop}`,
        );
        assert.equal(cloud.olderCalls.length, 3, "local revealOlder must not hit the network");
      }

      assert.deepEqual(errors, []);
    } finally {
      if (app) await app.close(); else { cloud.wss.close(); cloud.http.close(); }
    }
  });
}

test("prepend stays pixel-locked even when the top tool row merges into a collapsed multi-tool group", browserOptions, async () => {
  const chatId = sid(1);
  const lines = [];
  let cursor = 1;
  // Earlier page 1 (cursors 1..48): normal messages so page 3 exists if cascade happened.
  for (let i = 1; i <= 48; i++) {
    lines.push(record(cursor++, i % 2
      ? { role: "user", content: [{ type: "text", text: `Archive prompt #${i}` }] }
      : { role: "assistant", timestamp: 1_700_000_000_000 + cursor * 1000, content: [{ type: "text", text: `Archive reply #${i}` }] }));
  }
  // Boundary: cursors 49..50 are a tool call + result at the END of older page 2.
  lines.push(record(cursor++, {
    role: "assistant",
    timestamp: 1_700_000_200_000,
    content: [{ type: "toolCall", id: "call-older", name: "read", arguments: { path: "older.ts" } }],
  }));
  lines.push(record(cursor++, {
    role: "toolResult",
    toolCallId: "call-older",
    content: [{ type: "text", text: "older file contents" }],
  }));
  // Initial loaded tail starts at cursor 51 (20 records: 51..70):
  // Cursor 51 is a standalone tool call that WILL merge with call-older into a collapsed multi-tool group!
  lines.push(record(cursor++, {
    role: "assistant",
    timestamp: 1_700_000_201_000,
    content: [{ type: "toolCall", id: "call-boundary", name: "read", arguments: { path: "boundary.ts" } }],
  }));
  lines.push(record(cursor++, {
    role: "toolResult",
    toolCallId: "call-boundary",
    content: [{ type: "text", text: "boundary file contents" }],
  }));
  // Cursor 53 is the readable message directly below the boundary tool call.
  lines.push(record(cursor++, {
    role: "assistant",
    timestamp: 1_700_000_202_000,
    content: [{ type: "text", text: "Boundary anchor message right below the merged tool call." }],
  }));
  while (cursor <= 70) {
    lines.push(record(cursor++, cursor % 2
      ? { role: "user", content: [{ type: "text", text: `Tail prompt #${cursor}` }] }
      : { role: "assistant", timestamp: 1_700_000_000_000 + cursor * 1000, content: [{ type: "text", text: `Tail reply #${cursor}: keeping the initial page tall enough to scroll cleanly.` }] }));
  }

  const cloud = await startCloud(new Map([[chatId, lines]]), [listed(chatId, "Tool Merge Boundary", lines.length)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1180, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatId}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Boundary anchor message right below the merged tool call.", { exact: true }).waitFor({ timeout: 20_000 });
    await page.waitForFunction(() => {
      const el = document.querySelector("[data-testid=transcript]");
      return el && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    });

    // Hold the older page response while scrolling to scrollTop = 0 so the standalone boundary tool card
    // is the topmost visible element right before prepend!
    cloud.holdReplies("axo.client.session.older");
    await scrollUpTo(page, 0);
    await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
    assert.equal(cloud.olderCalls.length, 1);

    const topBefore = await measureTopVisibleRow(page);
    assert.ok(topBefore?.rowId, "captured topmost tool row before merge");
    const anchorRowId = await page.getByTestId("transcript").evaluate(scroller => {
      const target = Array.from(scroller.firstElementChild.children).find(el => el.textContent?.includes("Boundary anchor message right below the merged tool call."));
      return target?.getAttribute("data-row-id") ?? null;
    });
    assert.ok(anchorRowId, "found readable boundary message row id");
    const readableBefore = await measureRowOffset(page, anchorRowId);
    assert.ok(readableBefore, "measured readable boundary message before merge");

    // Release page 2: call-older merges with call-boundary into a collapsed 2-tool group, unmounting call-boundary!
    cloud.releaseReplies("axo.client.session.older");
    await page.getByText("Read 2 files", { exact: true }).waitFor({ timeout: 10_000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await sleep(150);

    // Confirm call-boundary truly collapsed out of the DOM AND our fallback candidate kept the readable message pixel-locked!
    assert.equal(await measureRowOffset(page, topBefore.rowId), null, "old standalone boundary tool row collapsed into multi-tool group");
    const readableAfter = await measureRowOffset(page, anchorRowId);
    assert.ok(readableAfter, "readable boundary message still mounted");
    assert.ok(
      Math.abs(readableAfter.offset - readableBefore.offset) <= 3,
      `readable message drifted when top tool merged: before=${readableBefore.offset}, after=${readableAfter.offset}, scrollTop=${readableAfter.scrollTop}`,
    );
    assert.ok(readableAfter.scrollTop > 500, `scrollTop shifted down across prepended history, got ${readableAfter.scrollTop}`);
    assert.equal(cloud.olderCalls.length, 1, "must NOT cascade-load older pages after tool-group merge");
    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close(); else { cloud.wss.close(); cloud.http.close(); }
  }
});

test("short prepended page restoring below OLDER_SLACK_PX stays anchored and waits for a second upward scroll", browserOptions, async () => {
  const chatId = sid(1);
  const lines = [];
  let cursor = 1;
  // Page 3 (earliest, cursors 1..20): normal messages that must NOT be auto-fetched on first prepend.
  for (let i = 1; i <= 20; i++) {
    lines.push(record(cursor++, i % 2
      ? { role: "user", content: [{ type: "text", text: `Earliest prompt #${i}` }] }
      : { role: "assistant", timestamp: 1_700_000_000_000 + cursor * 1000, content: [{ type: "text", text: `Earliest reply #${i}` }] }));
  }
  // Page 2 (cursors 21..70): 50 records consisting of 25 completed tool call+result pairs.
  // Because all 25 consecutive tool calls collapse into ONE compact multi-tool group (~60px tall),
  // restoring scrollTop after prepending page 2 lands well BELOW OLDER_SLACK_PX (400px)!
  for (let i = 1; i <= 25; i++) {
    const callId = `short-call-${i}`;
    lines.push(record(cursor++, {
      role: "assistant",
      timestamp: 1_700_000_100_000 + i * 1000,
      content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `file-${i}.ts` } }],
    }));
    lines.push(record(cursor++, {
      role: "toolResult",
      toolCallId: callId,
      content: [{ type: "text", text: `contents of file-${i}.ts` }],
    }));
  }
  // Page 1 (initial tail, cursors 71..90): 20 normal messages tall enough to scroll cleanly.
  for (let i = 1; i <= 20; i++) {
    lines.push(record(cursor++, i % 2
      ? { role: "user", content: [{ type: "text", text: `Current prompt #${i}` }] }
      : { role: "assistant", timestamp: 1_700_000_200_000 + i * 1000, content: [{ type: "text", text: `Current reply #${i}: paragraph one.\n\nParagraph two for tall initial page.` }] }));
  }

  const cloud = await startCloud(new Map([[chatId, lines]]), [listed(chatId, "Short Collapsed Page", lines.length)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1180, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatId}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Current reply #20:", { exact: false }).waitFor({ timeout: 20_000 });
    await page.waitForFunction(() => {
      const el = document.querySelector("[data-testid=transcript]");
      return el && el.scrollHeight > el.clientHeight + 200 && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    });

    // Scroll to the very top of page 1; hold page 2 so we capture Current prompt #1 right before commit.
    cloud.holdReplies("axo.client.session.older");
    await scrollUpTo(page, 0);
    await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
    assert.equal(cloud.olderCalls.length, 1);

    const beforeShort = await measureTopVisibleRow(page);
    assert.ok(beforeShort?.rowId, "captured anchor before short page 2");
    assert.equal(beforeShort.record, "71");

    cloud.releaseReplies("axo.client.session.older");
    await page.getByText("Read 25 files", { exact: true }).waitFor({ timeout: 10_000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await sleep(200);

    const afterShort = await measureRowOffset(page, beforeShort.rowId);
    assert.ok(afterShort, "anchor row still mounted after short page 2");
    assert.ok(
      Math.abs(afterShort.offset - beforeShort.offset) <= 3,
      `short page 2 anchor drifted: before=${beforeShort.offset}, after=${afterShort.offset}, scrollTop=${afterShort.scrollTop}`,
    );
    assert.ok(afterShort.scrollTop > 0 && afterShort.scrollTop < 400, `expected restored scrollTop inside OLDER_SLACK_PX, got ${afterShort.scrollTop}`);
    assert.equal(cloud.olderCalls.length, 1, "restoring into <400px short page must NOT cascade-load page 3");
    assert.equal(await page.getByText("Earliest prompt #1", { exact: true }).count(), 0);

    // Scrolling up a second time from the restored position cleanly loads page 3 while staying anchored!
    cloud.holdReplies("axo.client.session.older");
    await scrollUpTo(page, 0);
    await page.waitForFunction(() => document.body.textContent?.includes("Loading earlier messages…"), null, { timeout: 10_000 });
    assert.equal(cloud.olderCalls.length, 2, "second intentional upward scroll triggers page 3");

    const beforePage3 = await measureTopVisibleRow(page);
    assert.ok(beforePage3?.rowId);

    cloud.releaseReplies("axo.client.session.older");
    await page.getByText("Earliest prompt #1", { exact: true }).waitFor({ timeout: 10_000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await sleep(150);

    const afterPage3 = await measureRowOffset(page, beforePage3.rowId);
    assert.ok(afterPage3, "anchor row still mounted after page 3");
    assert.ok(
      Math.abs(afterPage3.offset - beforePage3.offset) <= 3,
      `page 3 anchor drifted: before=${beforePage3.offset}, after=${afterPage3.offset}`,
    );
    assert.equal(cloud.olderCalls.length, 2);
    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close(); else { cloud.wss.close(); cloud.http.close(); }
  }
});
