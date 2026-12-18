import assert from "node:assert/strict";
import test from "node:test";
import { canLeaveEndOnTouch, canLeaveEndOnWheel, followsAfterScroll, isAtScrollEnd } from "../src/chat/scroll-follow.ts";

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
