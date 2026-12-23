import assert from "node:assert/strict";
import test from "node:test";
import {
  canLeaveEndOnTouch,
  canLeaveEndOnWheel,
  computeAnchorShift,
  followsAfterScroll,
  isAtScrollEnd,
  shouldLoadOlderOnScroll,
} from "../src/chat/scroll-follow.ts";

test("a delayed scroll event after content growth does not invent reader movement", () => {
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1000, top: 1000, fromEnd: 200 }), true);
});

test("sub-pixel zoom drift and clamped shrinks keep following", () => {
  assert.equal(isAtScrollEnd(1.091), true);
  assert.equal(isAtScrollEnd(2), false);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1850.9, top: 1810.9, fromEnd: 1.091 }), true);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1000, top: 960, fromEnd: 80, clampedShrink: true }), true);
});

test("real upward movement leaves the end even within the following slack", () => {
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1000, top: 950, fromEnd: 50 }), false);
});

test("a reader in history is not pulled back by growing content", () => {
  assert.equal(followsAfterScroll({ wasFollowing: false, previousTop: 500, top: 500, fromEnd: 700 }), false);
});

test("scrolling down close to the end and a clamped shrink resume following", () => {
  assert.equal(followsAfterScroll({ wasFollowing: false, previousTop: 500, top: 1100, fromEnd: 30 }), true);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1000, top: 900, fromEnd: 0 }), true);
});

test("wheel and touch leaveEnd ignore non-scrollable, horizontal, pinch-zoom, and nested scroller gestures", () => {
  const baseWheel = { deltaX: 0, deltaY: -40, ctrlKey: false, defaultPrevented: false, scrollTop: 500, scrollHeight: 1500, clientHeight: 800, nestedCanScrollUp: false };
  assert.equal(canLeaveEndOnWheel(baseWheel), true);
  assert.equal(canLeaveEndOnWheel({ ...baseWheel, scrollTop: 0, scrollHeight: 800 }), false);
  assert.equal(canLeaveEndOnWheel({ ...baseWheel, ctrlKey: true }), false);
  assert.equal(canLeaveEndOnWheel({ ...baseWheel, deltaX: 40, deltaY: -2 }), false);
  assert.equal(canLeaveEndOnWheel({ ...baseWheel, nestedCanScrollUp: true }), false);
  assert.equal(canLeaveEndOnWheel({ ...baseWheel, deltaY: 20 }), false);

  const baseTouch = { dx: 0, dy: 12, scrollTop: 500, scrollHeight: 1500, clientHeight: 800, nestedCanScrollUp: false };
  assert.equal(canLeaveEndOnTouch(baseTouch), true);
  assert.equal(canLeaveEndOnTouch({ ...baseTouch, scrollTop: 0, scrollHeight: 800 }), false);
  assert.equal(canLeaveEndOnTouch({ ...baseTouch, dx: 20, dy: 8 }), false);
  assert.equal(canLeaveEndOnTouch({ ...baseTouch, nestedCanScrollUp: true }), false);
  assert.equal(canLeaveEndOnTouch({ ...baseTouch, dy: 1 }), false);
});

test("computeAnchorShift locks viewport on prepends, preserves concurrent scroll, and falls back when top tool row collapses", () => {
  const snapshot = {
    candidates: [
      { rowId: "tool-181", offset: 40, docTop: 140 },
      { rowId: "msg-182", offset: 120, docTop: 220 },
    ],
    scrollTop: 100,
    scrollHeight: 2000,
  };

  // Normal prepend of 3000px above tool-181 with no user scroll.
  assert.equal(
    computeAnchorShift(snapshot, 100, 5000, c => (c.rowId === "tool-181" ? 3040 : 3120), true),
    3000,
  );

  // Streaming growth below the viewport while user scrolled up -30px (scrollTop 100 -> 70, offset 40 -> 70):
  // docTop is still 140, so shift must be 0 (never snap user back!).
  assert.equal(
    computeAnchorShift(snapshot, 70, 2400, c => (c.rowId === "tool-181" ? 70 : 150), false),
    0,
  );

  // Concurrent user scroll (-30px) AND prepend (+3000px): preserves user scroll while compensating +3000px.
  assert.equal(
    computeAnchorShift(snapshot, 70, 5000, c => (c.rowId === "tool-181" ? 3070 : 3150), true),
    3000,
  );

  // Top tool row merged into a collapsed multi-tool group (returns null), so msg-182 anchors exact pixel position.
  assert.equal(
    computeAnchorShift(snapshot, 100, 4960, c => (c.rowId === "tool-181" ? null : 3080), true),
    2960,
  );

  // All candidates detached: scrollHeight fallback applies ONLY on prepend (allowHeightFallback=true).
  assert.equal(computeAnchorShift(snapshot, 100, 4800, () => null, true), 2800);
  assert.equal(computeAnchorShift(snapshot, 100, 4800, () => null, false), 0);
});

test("shouldLoadOlderOnScroll requires upward movement and blocks programmatic or pending cascades", () => {
  // User scrolls up into top slack zone -> triggers.
  assert.equal(shouldLoadOlderOnScroll({
    following: false, pendingPrepend: false, previousTop: 500, top: 200, slackPx: 400,
  }), true);

  // Programmatic restore lands in a short page (still < 400px) -> must NOT cascade.
  assert.equal(shouldLoadOlderOnScroll({
    following: false, pendingPrepend: false, previousTop: 220, top: 220, slackPx: 400, programmatic: true,
  }), false);
  assert.equal(shouldLoadOlderOnScroll({
    following: false, pendingPrepend: false, previousTop: 220, top: 220, slackPx: 400, programmatic: false,
  }), false);

  // Second intentional upward scroll from short page (220 -> 100) -> triggers next page.
  assert.equal(shouldLoadOlderOnScroll({
    following: false, pendingPrepend: false, previousTop: 220, top: 100, slackPx: 400,
  }), true);

  // In-flight prepend or following bottom -> never triggers.
  assert.equal(shouldLoadOlderOnScroll({
    following: false, pendingPrepend: true, previousTop: 220, top: 100, slackPx: 400,
  }), false);
  assert.equal(shouldLoadOlderOnScroll({
    following: true, pendingPrepend: false, previousTop: 220, top: 100, slackPx: 400,
  }), false);
});
