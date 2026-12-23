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

/** One visible row snapshot captured before a prepend or layout mutation. */
export interface AnchorCandidate {
  readonly rowId: string | null;
  /** Viewport offset relative to the scroller's top edge (`box.top - scrollerTop`). */
  readonly offset: number;
  /** Document-space offset inside the scroller (`scrollTop + offset`), invariant to user scrolling. */
  readonly docTop: number;
}

/** Snapshot of visible rows and scroll geometry used to keep reading position locked across prepends. */
export interface ScrollAnchorSnapshot<T extends AnchorCandidate = AnchorCandidate> {
  readonly candidates: readonly T[];
  readonly scrollTop: number;
  readonly scrollHeight: number;
}

/** Inputs to decide whether a scroll event should trigger loading or revealing older history. */
export interface OlderLoadObservation {
  following: boolean;
  pendingPrepend: boolean;
  previousTop: number;
  top: number;
  slackPx: number;
  /** True when the scroll event matches a scrollTop just written programmatically. */
  programmatic?: boolean;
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

/**
 * Computes how much `scrollTop` must shift to keep the anchored content locked in place after
 * content changes above it. Uses document-space (`scrollTop + offset`) shift so concurrent user
 * scrolling between capture and restore is preserved rather than snapped back.
 */
export function computeAnchorShift<T extends AnchorCandidate>(
  snapshot: ScrollAnchorSnapshot<T> | null,
  currentScrollTop: number,
  currentScrollHeight: number,
  resolveOffset: (candidate: T) => number | null,
  allowHeightFallback: boolean,
): number {
  if (!snapshot) return 0;
  for (const candidate of snapshot.candidates) {
    const currentOffset = resolveOffset(candidate);
    if (currentOffset !== null) {
      return (currentScrollTop + currentOffset) - candidate.docTop;
    }
  }
  if (!allowHeightFallback) return 0;
  const heightDelta = currentScrollHeight - snapshot.scrollHeight;
  return heightDelta > 0 ? heightDelta : 0;
}

/**
 * Whether a scroll event near the top should trigger revealing or fetching the next older page.
 * Requires actual upward movement and ignores programmatic anchor restorations so a short
 * prepended page or in-flight prepend never cascades automatically through older pages.
 */
export function shouldLoadOlderOnScroll({
  following, pendingPrepend, previousTop, top, slackPx, programmatic = false,
}: OlderLoadObservation): boolean {
  if (following || pendingPrepend || programmatic) return false;
  if (top >= slackPx) return false;
  return top < previousTop - 0.5;
}
