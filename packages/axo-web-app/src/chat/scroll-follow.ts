/** Browser geometry for one scroll event, which may arrive after content grows. */
export interface ScrollObservation {
  wasFollowing: boolean;
  previousTop: number;
  top: number;
  fromEnd: number;
  /** True when layout shrank maxScrollTop and clamped scrollTop downward to the new end. */
  clampedShrink?: boolean;
}

/** Wheel gesture geometry evaluated before a scroll event arrives. */
export interface WheelLeaveObservation {
  deltaX: number;
  deltaY: number;
  ctrlKey: boolean;
  defaultPrevented: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  nestedCanScrollUp: boolean;
}

/** Touch drag geometry evaluated before a scroll event arrives. */
export interface TouchLeaveObservation {
  dx: number;
  dy: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  nestedCanScrollUp: boolean;
}

const FOLLOW_SLACK_PX = 80;
/** Tolerance for sub-pixel rounding at fractional DPR or browser zoom (where max scrollTop can leave ~1.1px). */
export const AT_END_PX = 2;

export function isAtScrollEnd(fromEnd: number): boolean {
  return fromEnd < AT_END_PX;
}

export function followsAfterScroll({ wasFollowing, previousTop, top, fromEnd, clampedShrink = false }: ScrollObservation): boolean {
  const goingUp = top < previousTop - 0.5;
  // A queued programmatic scroll can be delivered after a row grew. Distance
  // alone is not evidence the reader left; actual upward movement is.
  return isAtScrollEnd(fromEnd) || (wasFollowing && clampedShrink) || (!goingUp && (wasFollowing || fromEnd < FOLLOW_SLACK_PX));
}

/** Whether a wheel event on the transcript represents an intentional upward scroll of the transcript itself. */
export function canLeaveEndOnWheel({
  deltaX, deltaY, ctrlKey, defaultPrevented, scrollTop, scrollHeight, clientHeight, nestedCanScrollUp,
}: WheelLeaveObservation): boolean {
  if (defaultPrevented || ctrlKey || deltaY >= 0) return false;
  if (Math.abs(deltaX) > Math.abs(deltaY)) return false;
  if (scrollTop <= 0.5 || scrollHeight <= clientHeight + 1) return false;
  if (nestedCanScrollUp) return false;
  return true;
}

/** Whether a touch move on the transcript represents an intentional upward scroll of the transcript itself. */
export function canLeaveEndOnTouch({
  dx, dy, scrollTop, scrollHeight, clientHeight, nestedCanScrollUp,
}: TouchLeaveObservation): boolean {
  if (dy <= 2 || Math.abs(dx) > dy) return false;
  if (scrollTop <= 0.5 || scrollHeight <= clientHeight + 1) return false;
  if (nestedCanScrollUp) return false;
  return true;
}
