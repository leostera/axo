import { Fragment, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent, type TouchEvent, type WheelEvent } from "react";
import { ASSET_LIMITS, type ElicitationHistoryEntry, type McpAppModelContextUpdate } from "@axo/protocol";
import { flushSync } from "react-dom";
import { AxoMascot } from "../axo-mascot.tsx";
import { BrandIcon } from "./brand-icon.tsx";
import { hostIcon } from "./host-model.ts";
import { Icon } from "./icons.tsx";
import { SessionDetails } from "./session-details.tsx";
import { ElicitationCard, ElicitationHistoryRow, MessageView, PendingView, QuestionCard } from "./message-views.tsx";
import { isVoiceMessage, RecordingPlayer } from "./voice-playback.tsx";
import { dictationUnavailable } from "./browser-dictation.ts";
import type { DraftDictation } from "./draft-dictation.ts";
import { dictationDownloadMB } from "./parakeet-assets.ts";
import { waveformHeight, type VoicePrompt } from "./voice.ts";
import { ConversationFeed, type FeedItem } from "./feed.ts";
import { HoldRow } from "./tool-views.tsx";
import { McpAppHostBridgeContext, type McpAppHostBridge } from "./widget-frame.tsx";
import { invokeMcpfsUiToolCall } from "./mcp-apps.ts";
import { ProjectLink, useProjects } from "./projects.tsx";
import { WorkspaceControls } from "./project-workspace.tsx";
import { ShowSidebar } from "./sidebar-toggle.tsx";
import { chatList } from "./chat-list.tsx";
import { agentLabel, chatTitle, maxMessageBytes, type ChatWorkbench, type DraftAttachment } from "./workbench.ts";
import { BranchContext, BranchNotice, BranchPicker, BranchTrails, SavedVersion, useBranchScope } from "./branches.tsx";
import { rowAt, type Split } from "./branch-history.ts";
import { QueuedMessages } from "./queued-messages.tsx";
import { SendButton, CompletionMenu } from "./composer-controls.tsx";
import { useComposerFocus } from "./composer-focus.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { NewSessionPicker } from "./new-session-picker.tsx";
import { insertSkill, matchingSkills, skillName, skillPrompt, skillQuery } from "./skills.ts";
import { matchingCommands, slashQuery, withCommand } from "./pi-controls.ts";
import { canAnswerQuestionHere, type Delivery } from "./transcript.ts";
import { noteRender } from "./render-count.ts";
import { canLeaveEndOnTouch, canLeaveEndOnWheel, computeAnchorShift, followsAfterScroll, hasUnreportedUpwardScroll, isAtScrollEnd, shouldLoadOlderOnScroll, type AnchorCandidate, type ScrollAnchorSnapshot } from "./scroll-follow.ts";

/** How close to the top starts reading the page before. */
const OLDER_SLACK_PX = 400;
/** Rows mounted initially when opening or switching to a session so switch cost stays O(1). */
const INITIAL_VISIBLE_ROWS = 20;
/** Additional already-loaded rows revealed locally per upward scroll step before hitting the network. */
const REVEAL_OLDER_STEP = 30;

/** The current chat or draft. Narrow layouts reach the sidebar through the menu button. */
export function Conversation({ coordinator, basePath, workbench, wide, visible, focusBlocked = false, onShowChats, onToggleInfo, onApps, dictation }: {
  coordinator?: boolean;
  basePath: string;
  workbench: ChatWorkbench;
  wide: boolean;
  visible: boolean;
  focusBlocked?: boolean;
  onShowChats: () => void;
  onToggleInfo: () => void;
  /** Settings › Apps: what the Session can use, from the box's + menu (Plugins). */
  onApps?: () => void;
  dictation: DraftDictation | null;
}) {
  noteRender("Conversation");
  const host = workbench.openHost;
  const session = workbench.selectedSession;
  const projects = useProjects();
  const project = workbench.newProjectId
    ? projects.projects.find(p => p.id === workbench.newProjectId)
    : host && session ? projects.of({ hostId: host.hostId, sessionId: session.sessionId }) : undefined;
  const selection = workbench.selection;
  const assistant = workbench.isAssistant;
  const resolvingAssistant = assistant && selection?.kind === "new" && !workbench.assistantReady;
  const title = assistant ? "Axo assistant" : coordinator && !session ? "Coordinator" : chatTitle(session);
  const chat = session ? workbench.chat(session.sessionId) : null;
  const transcript = chat?.transcript ?? null;
  const scope = useBranchScope(workbench, basePath);
  const readOnly = workbench.readOnly;
  const online = !resolvingAssistant && workbench.canSendToSelection;
  // Delivery readiness gates Send, never the live draft or its focus.
  const canCompose = !readOnly;
  const draftKey = workbench.selectedDraftKey;
  useLayoutEffect(() => {
    if (!visible) dictation?.composerHidden();
  }, [dictation, visible]);

  const shouldPrewarm = visible && canCompose;
  useEffect(() => {
    if (!dictation || !draftKey || !shouldPrewarm) return;
    let attempt: AbortController | undefined;
    const update = () => {
      if (document.visibilityState !== "visible") {
        attempt?.abort();
        attempt = undefined;
      } else if (!attempt) {
        attempt = new AbortController();
        void dictation.prewarm(attempt.signal);
      }
    };
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      document.removeEventListener("visibilitychange", update);
      attempt?.abort();
    };
  }, [dictation, draftKey, shouldPrewarm]);

  // The rows, kept by the feed as the transcript changes; the list renders only as one is added.
  const feed = session && chat ? chat.feed : noFeed;
  const hasQueuedBacklog = useSyncExternalStore(feed.subscribeBacklog, () => feed.hasQueuedBacklog, () => false);
  // Render only the visible tail on session switch so switching to a 500-message session mounts
  // ~16 rows instead of the whole transcript. Scrolling up reveals hidden local rows first, then
  // fetches older server pages.
  const sessionKey = session?.sessionId ?? null;
  const isCached = Boolean(chat?.cached);
  const [tailWindow, setTailWindow] = useState<{ sessionId: string | null; cached: boolean; seeded: boolean; hiddenTop: number }>({
    sessionId: sessionKey,
    cached: isCached,
    seeded: feed.items.length > 0,
    hiddenTop: Math.max(0, feed.items.length - INITIAL_VISIBLE_ROWS),
  });
  let hiddenTop = tailWindow.hiddenTop;
  let needsWindowSync = false;
  let nextSeeded = tailWindow.seeded;
  if (tailWindow.sessionId !== sessionKey || (tailWindow.cached && !isCached)) {
    hiddenTop = Math.max(0, feed.items.length - INITIAL_VISIBLE_ROWS);
    nextSeeded = feed.items.length > 0;
    needsWindowSync = true;
  } else if (!tailWindow.seeded && feed.items.length > 0) {
    hiddenTop = Math.max(0, feed.items.length - INITIAL_VISIBLE_ROWS);
    nextSeeded = true;
    needsWindowSync = true;
  } else {
    const clamped = Math.min(tailWindow.hiddenTop, Math.max(0, feed.items.length - INITIAL_VISIBLE_ROWS));
    if (clamped !== tailWindow.hiddenTop) {
      hiddenTop = clamped;
      needsWindowSync = true;
    }
  }
  useLayoutEffect(() => {
    if (needsWindowSync) setTailWindow({ sessionId: sessionKey, cached: isCached, seeded: nextSeeded, hiddenTop });
  }, [needsWindowSync, sessionKey, isCached, nextSeeded, hiddenTop]);
  const scroller = useRef<HTMLDivElement>(null);
  /** The row the reader just opened or folded, where it was: the next layout keeps it there. */
  const held = useRef<HeldAnchor | null>(null);
  const holdRow = useCallback((row: Element) => {
    const element = scroller.current;
    if (!element) return;
    pendingSendScroll.current = false;
    held.current = { element: row, offset: row.getBoundingClientRect().top - element.getBoundingClientRect().top };
  }, []);
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  const lastMaxScrollTop = useRef(0);
  const lastClientHeight = useRef(0);
  /**
   * True briefly after an explicit user send so layout/footer transitions on that send always
   * scroll the newly appended message into view rather than false-detaching. Cleared on the next
   * animation frame or immediately on any user upward scroll gesture.
   */
  const pendingSendScroll = useRef(false);
  const pendingSendFrame = useRef(0);
  useEffect(() => () => {
    cancelAnimationFrame(pendingSendFrame.current);
  }, []);
  /**
   * The visible rows at the top of the view and their document-space offsets. Whatever goes in
   * above them (an older page, a loading note) shifts scrollTop by the exact layout delta so what
   * is being read stays pixel-locked.
   */
  const anchor = useRef<ScrollAnchor | null>(null);
  /** Fresh anchor captured synchronously right before prepended rows commit to the DOM. */
  const prependAnchor = useRef<ScrollAnchor | null>(null);
  /** True from pre-commit prepend capture until synchronous layout restoration finishes. */
  const pendingPrepend = useRef(false);
  /** ScrollTop written programmatically by anchor restoration so its queued scroll event never cascades loads. */
  const programmaticScrollTop = useRef<number | null>(null);
  const hiddenTopRef = useRef(hiddenTop);
  hiddenTopRef.current = hiddenTop;
  const revealOlder = useCallback(() => {
    if (hiddenTopRef.current > 0) {
      const element = scroller.current;
      if (element && !following.current && !held.current && !pendingPrepend.current) {
        prependAnchor.current = findAnchor(element) ?? anchor.current;
        pendingPrepend.current = true;
      }
      const nextHiddenTop = Math.max(0, hiddenTopRef.current - REVEAL_OLDER_STEP);
      hiddenTopRef.current = nextHiddenTop;
      setTailWindow(prev => ({
        sessionId: sessionKey,
        cached: isCached,
        seeded: true,
        hiddenTop: Math.max(0, Math.min(prev.sessionId === sessionKey ? prev.hiddenTop : nextHiddenTop, nextHiddenTop)),
      }));
      return true;
    }
    return false;
  }, [sessionKey, isCached]);
  const feedRef = useRef(feed);
  feedRef.current = feed;
  const sessionRef = useRef(session?.sessionId ?? null);
  sessionRef.current = session?.sessionId ?? null;
  const dismiss = useCallback((id: string) => {
    if (sessionRef.current) workbench.dismissPending(sessionRef.current, id);
  }, [workbench]);
  const recordScrollMetrics = (element: HTMLDivElement) => {
    lastScrollTop.current = element.scrollTop;
    lastMaxScrollTop.current = Math.max(0, element.scrollHeight - element.clientHeight);
    lastClientHeight.current = element.clientHeight;
  };
  const followEnd = (element: HTMLDivElement) => {
    const moved = scrollToEnd(element);
    // Record commanded movement now, not when its delayed scroll event arrives.
    recordScrollMetrics(element);
    programmaticScrollTop.current = moved ? element.scrollTop : null;
  };
  const pinToBottom = useCallback((options?: { flushReveal?: boolean }) => {
    if (options?.flushReveal) feedRef.current.flushReveal();
    following.current = true;
    pendingSendScroll.current = true;
    cancelAnimationFrame(pendingSendFrame.current);
    pendingSendFrame.current = requestAnimationFrame(() => {
      pendingSendFrame.current = requestAnimationFrame(() => {
        pendingSendScroll.current = false;
      });
    });
    setShowJump(false);
    setHasNew(false);
    held.current = null;
    anchor.current = null;
    prependAnchor.current = null;
    pendingPrepend.current = false;
    programmaticScrollTop.current = null;
    if (scroller.current) followEnd(scroller.current);
  }, []);
  const applyAnchorRestore = useCallback((element: HTMLDivElement, allowHeightFallback: boolean) => {
    const targetAnchor = prependAnchor.current ?? anchor.current;
    const moved = restoreScrollAnchor(element, targetAnchor, allowHeightFallback);
    if (moved) {
      programmaticScrollTop.current = element.scrollTop;
    }
    recordScrollMetrics(element);
    prependAnchor.current = null;
    pendingPrepend.current = false;
    anchor.current = findAnchor(element);
  }, []);
  /**
   * Runs synchronously in layout effects after transcript/row commits:
   * - When following the end, keeps tracked bounds in sync across clamped shrinks (e.g. a completed
   *   tool card collapsing its running preview) and pins to bottom.
   * - When scrolled up in history, synchronously restores the scroll anchor BEFORE paint,
   *   ResizeObserver, or any queued scroll event can observe prepended rows at the old scrollTop.
   */
  const syncLayout = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    if (held.current) {
      const opened = held.current;
      held.current = null;
      const moved = restoreHeldAnchor(element, opened);
      if (moved) programmaticScrollTop.current = element.scrollTop;
      recordScrollMetrics(element);
      following.current = isAtScrollEnd(element.scrollHeight - element.scrollTop - element.clientHeight);
      setShowJump(!following.current);
      prependAnchor.current = null;
      pendingPrepend.current = false;
      anchor.current = findAnchor(element);
      return;
    }
    if (following.current) {
      const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
      const clientHeightGrowth = Math.max(0, element.clientHeight - lastClientHeight.current);
      if (pendingSendScroll.current) {
        followEnd(element);
      } else if (maxTop < lastMaxScrollTop.current - 0.5 && isAtScrollEnd(maxTop - element.scrollTop)) {
        recordScrollMetrics(element);
      } else if (hasUnreportedUpwardScroll({
        scrollTop: element.scrollTop,
        lastScrollTop: lastScrollTop.current,
        maxTop,
        lastMaxScrollTop: lastMaxScrollTop.current,
        clientHeightGrowth,
      })) {
        return;
      } else {
        followEnd(element);
      }
      anchor.current = findAnchor(element);
      return;
    }
    applyAnchorRestore(element, pendingPrepend.current);
  }, [applyAnchorRestore]);
  const [showJump, setShowJump] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const messageCount = transcript?.messages.length ?? 0;
  /** The newest row as of the last layout: a different one is something new below. */
  const seenLastRow = useRef<string | undefined>(undefined);
  const seenLastMessage = useRef<string | undefined>(undefined);

  // Capture live DOM geometry synchronously BEFORE React renders/commits prepended feed rows
  // (e.g. when loadOlderHistory finishes) so the anchor reflects the exact pre-prepend viewport.
  useLayoutEffect(() => {
    let prevFirstId = feed.items[0]?.id ?? null;
    return feed.subscribe(() => {
      const didPrepend = hasPrependedBefore(feed.items, prevFirstId);
      prevFirstId = feed.items[0]?.id ?? null;
      const element = scroller.current;
      if (!didPrepend || !element || following.current || held.current) return;
      if (!pendingPrepend.current) {
        prependAnchor.current = findAnchor(element) ?? anchor.current;
        pendingPrepend.current = true;
      }
    });
  }, [feed]);

  // A new chat on screen starts at its newest message; before it is drawn, so it never shows
  // anywhere else first.
  useLayoutEffect(() => {
    following.current = true;
    pendingSendScroll.current = false;
    cancelAnimationFrame(pendingSendFrame.current);
    anchor.current = null;
    prependAnchor.current = null;
    pendingPrepend.current = false;
    programmaticScrollTop.current = null;
    held.current = null;
    seenLastRow.current = feed.items.at(-1)?.id;
    seenLastMessage.current = feed.lastMessageId;
    setShowJump(false);
    setHasNew(false);
    if (scroller.current) followEnd(scroller.current);
  }, [session?.sessionId, selection?.kind]);

  // Leave room below the last message for the floating footer as it grows. Keep following
  // the end if it was already in view.
  const section = useRef<HTMLElement>(null);
  const footer = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = footer.current;
    if (!bar) return;
    const fit = () => {
      section.current?.style.setProperty("--footer-height", `${bar.offsetHeight}px`);
      const element = scroller.current;
      if (element && following.current) followEnd(element);
    };
    fit();
    // The transcript is observed too. Change its padding outside this observer's delivery cycle.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(bar);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  // Where the transcript is scrolled to is decided here alone (RFD0040): whatever changes it (a row
  // added, a reply growing as its words come out, an older page on top) changes the column's size,
  // and this runs after layout and before paint. Following, the end; otherwise what is read stays
  // where it is, and a row added below says something is new.
  useLayoutEffect(() => {
    const element = scroller.current;
    const column = element?.firstElementChild;
    if (!element || !column) return;
    const observer = new ResizeObserver(() => {
      const last = feedRef.current.items.at(-1)?.id;
      // A waiting prompt can remain the last row while new output arrives ahead of it.
      const message = feedRef.current.lastMessageId;
      const added = last !== seenLastRow.current || message !== seenLastMessage.current;
      seenLastRow.current = last;
      seenLastMessage.current = message;
      const opened = held.current;
      held.current = null;
      if (opened) {
        // A row the reader opened or folded stays where it is; the end is followed again only if
        // it is still in view.
        const moved = restoreHeldAnchor(element, opened);
        if (moved) programmaticScrollTop.current = element.scrollTop;
        recordScrollMetrics(element);
        following.current = isAtScrollEnd(element.scrollHeight - element.scrollTop - element.clientHeight);
        setShowJump(!following.current);
        anchor.current = findAnchor(element);
      } else if (following.current) {
        // Respect an upward scroll whose scroll event has not been dispatched yet, while still
        // following across layout shrinks, viewport growth clamps, and explicit user sends.
        const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
        const clientHeightGrowth = Math.max(0, element.clientHeight - lastClientHeight.current);
        if (!pendingSendScroll.current && hasUnreportedUpwardScroll({
          scrollTop: element.scrollTop,
          lastScrollTop: lastScrollTop.current,
          maxTop,
          lastMaxScrollTop: lastMaxScrollTop.current,
          clientHeightGrowth,
        })) {
          following.current = false;
          recordScrollMetrics(element);
          setShowJump(true);
          if (added) setHasNew(true);
        } else {
          followEnd(element);
        }
        anchor.current = findAnchor(element);
      } else {
        applyAnchorRestore(element, pendingPrepend.current);
        if (added) setHasNew(true);
      }
    });
    observer.observe(column);
    observer.observe(element); // Viewport/keyboard resizing can hide the tail without changing rows.
    return () => observer.disconnect();
  }, [applyAnchorRestore]);

  const onScroll = () => {
    const element = scroller.current;
    if (!element || !session) return;
    const top = element.scrollTop;
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const fromEnd = maxTop - top;
    const isProgrammatic = programmaticScrollTop.current !== null && Math.abs(top - programmaticScrollTop.current) < 1;
    programmaticScrollTop.current = null;
    const previousTop = lastScrollTop.current;
    const clientHeightGrowth = Math.max(0, element.clientHeight - lastClientHeight.current);
    const clampedShrink = maxTop < lastMaxScrollTop.current - 0.5 && isAtScrollEnd(fromEnd);
    if (!isProgrammatic) {
      // Near the end follows again, unless the view is on its way up from there.
      following.current = followsAfterScroll({
        wasFollowing: following.current, previousTop,
        top, fromEnd, clampedShrink, clientHeightGrowth,
      });
      if (!following.current) pendingSendScroll.current = false;
    }
    recordScrollMetrics(element);
    setShowJump(!following.current);
    if (following.current) setHasNew(false);
    if (!pendingPrepend.current) {
      anchor.current = findAnchor(element);
    }
    if (shouldLoadOlderOnScroll({
      following: following.current,
      pendingPrepend: pendingPrepend.current,
      previousTop,
      top,
      slackPx: OLDER_SLACK_PX,
      programmatic: isProgrammatic,
    })) {
      if (!revealOlder() && chat?.history.kind === "loaded" && chat.history.hasOlder) {
        void workbench.loadOlderHistory(session.sessionId);
      }
    }
  };

  // Scrolling up leaves the end at once, before the first scroll event: a reply growing meanwhile
  // must not pull the view back down mid-fling.
  const leaveEnd = () => {
    const element = scroller.current;
    if (!following.current || !element) return;
    if (element.scrollTop <= 0.5 || element.scrollHeight <= element.clientHeight + 1) return;
    following.current = false;
    pendingSendScroll.current = false;
    anchor.current = findAnchor(element);
    setShowJump(true);
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    const element = scroller.current;
    if (!element) return;
    if (canLeaveEndOnWheel({
      deltaX: event.deltaX, deltaY: event.deltaY, ctrlKey: event.ctrlKey,
      defaultPrevented: event.defaultPrevented,
      scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
      nestedCanScrollUp: hasNestedUpwardScroller(event.target, element),
    })) leaveEnd();
  };
  const touchPoint = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    touchPoint.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const element = scroller.current;
    const touch = event.touches[0];
    if (element && touch && touchPoint.current) {
      // A finger moving down the screen scrolls the transcript up.
      const dx = touch.clientX - touchPoint.current.x;
      const dy = touch.clientY - touchPoint.current.y;
      if (canLeaveEndOnTouch({
        dx, dy,
        scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
        nestedCanScrollUp: hasNestedUpwardScroller(event.target, element),
      })) leaveEnd();
    }
    touchPoint.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  };

  const jumpToEnd = () => {
    const element = scroller.current;
    if (!element) return;
    following.current = true;
    pendingSendScroll.current = false;
    setShowJump(false);
    setHasNew(false);
    held.current = null;
    anchor.current = null;
    prependAnchor.current = null;
    pendingPrepend.current = false;
    programmaticScrollTop.current = null;
    // Commit all revealed rows before measuring the destination; never scroll to yesterday's tail.
    flushSync(() => { if (session) void workbench.jumpToLatest(session.sessionId); });
    followEnd(element);
  };

  // Re-pin to the bottom after any user submission (composer Enter/Send, voice dictation,
  // MCP App ui/message, or queued steer) once the newly appended row has committed to the DOM.
  const lastHandledSendRevision = useRef(workbench.sendRevision);
  useLayoutEffect(() => {
    if (workbench.sendRevision === lastHandledSendRevision.current) return;
    lastHandledSendRevision.current = workbench.sendRevision;
    if (workbench.lastSentSessionId !== null && workbench.lastSentSessionId !== sessionKey) return;
    pinToBottom({ flushReveal: true });
  }, [workbench.sendRevision, workbench.lastSentSessionId, sessionKey, pinToBottom]);

  const send = async (delivery: Delivery = "interrupt") => {
    pinToBottom({ flushReveal: true });
    await workbench.send(delivery);
  };

  const startingPrompts = workbench.startingPrompts;
  const awaitingReply = startingPrompts.some(prompt => prompt.state === "sending") || chat?.pending.some(p => p.state === "sending" || p.state === "sent" || p.state === "waking");
  const working = Boolean(transcript?.working || (!chat?.cached && (session?.status === "working" || session?.status === "starting")));
  const canStop = online && !chat?.cached && working && !chat?.stopping;
  // A stop goes at once, without asking: interrupting has to be quick, and a reply stopped by
  // mistake costs only sending the message again.
  const stopReply = () => {
    if (canStop && session) void workbench.stop(session.sessionId);
  };
  const history = chat?.history ?? { kind: "none" as const };
  // If a small initial tail (e.g. tool results folding into earlier tool calls) does not yet fill
  // the viewport, expand local hidden rows or pull one older page so the screen never looks sparse.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !session || !following.current) return;
    if (element.clientHeight === 0 || element.scrollHeight > element.clientHeight + 2) return;
    if (hiddenTop > 0) {
      revealOlder();
    } else if (history.kind === "loaded" && history.hasOlder) {
      void workbench.loadOlderHistory(session.sessionId);
    }
  }, [session?.sessionId, history.kind, history.kind === "loaded" ? history.records : 0, hiddenTop, revealOlder, workbench]);
  // A link can target a split well before the initial window. Read earlier pages only until
  // its preceding row is present, then mount that row and place it where the reader left it.
  const focus = workbench.branchFocus;
  const placed = useRef<typeof focus>(undefined);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !session || !focus || focus === placed.current || chat?.cached || history.kind !== "loaded") return;
    if (focus.cursor === "end") {
      placed.current = focus;
      following.current = true;
      followEnd(element);
      return;
    }
    if (!scope || !transcript) return;
    const row = rowAt(feed.items, focus.cursor);
    if (row === -1 && history.hasOlder && !workbench.failure) {
      void workbench.loadOlderHistory(session.sessionId);
      return;
    }
    if (hiddenTop > Math.max(0, row - 3)) {
      setTailWindow({ sessionId: session.sessionId, cached: false, seeded: true, hiddenTop: Math.max(0, row - 3) });
      return;
    }
    const split = element.querySelector<HTMLElement>(`[data-split="${focus.cursor}"]`);
    const target = split ?? element.querySelector<HTMLElement>(`[data-record="${focus.cursor}"]`);
    const y = focus.offset ?? (element.getBoundingClientRect().top + element.clientHeight * 0.38);
    const moved = setScrollTop(element, target ? element.scrollTop + target.getBoundingClientRect().top - y : 0);
    placed.current = focus;
    following.current = isAtScrollEnd(element.scrollHeight - element.scrollTop - element.clientHeight);
    pendingSendScroll.current = false;
    setShowJump(!following.current);
    if (moved) programmaticScrollTop.current = element.scrollTop;
    recordScrollMetrics(element);
    prependAnchor.current = null;
    pendingPrepend.current = false;
    anchor.current = findAnchor(element);
  }, [scope, session, focus, feed, chat?.cached, transcript, history, hiddenTop, workbench]);

  const requests = useInlineRequests(workbench, host?.hostId, readOnly ? undefined : session?.sessionId);
  const answers = session && !chat?.cached ? workbench.answers : undefined;
  const empty = !session || (requests.length === 0 && !answers?.entries.length && messageCount === 0 && !transcript?.live.length && !chat?.waiting.length);
  // Keep commanded scroll tracking in sync across layout shrinks (e.g. activity row unmounting
  // before a queued scroll event fires), restore prepend/history-note anchors synchronously, and
  // sync seen-row markers when initial short history loads without resizing the min-height: 100% column.
  const hasOlderHistory = history.kind === "loaded" ? history.hasOlder : null;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (following.current && history.kind === "loaded" && element.scrollHeight <= element.clientHeight + 2) {
      seenLastRow.current = feed.items.at(-1)?.id;
      seenLastMessage.current = feed.lastMessageId;
    }
    syncLayout();
  }, [session?.sessionId, history.kind, hasOlderHistory, working, awaitingReply, requests.length, empty, hiddenTop, showJump, hasQueuedBacklog, syncLayout]);
  const trouble = !host ? null
    : workbench.hostsPhase === "cached" ? `Connecting to ${host.label}…`
    : host.status !== "online" ? `${host.label} is offline`
      : chat?.restarting ? "Restarting Pi…"
      : workbench.link === "reconnecting" ? `Reconnecting to ${host.label}…` : null;
  const activityTitle = chat?.stopping ? "Stopping…"
    : transcript?.question ? "Waiting for your answer"
      : transcript?.messages.some(message => message.tool?.status === "running") ? "Using tools…" : "Thinking…";

  const widgetModelContextRef = useRef<Map<string, McpAppModelContextUpdate>>(new Map());
  useEffect(() => {
    widgetModelContextRef.current.clear();
  }, [sessionKey]);
  const mcpAppBridge = useMemo<McpAppHostBridge>(() => ({
    callTool: ({ name, arguments: args, uri, server, toolName }) =>
      invokeMcpfsUiToolCall({ server, name, arguments: args, uri, toolName }),
    sendMessage: readOnly ? undefined : async (text: string) => {
      const outcome = await workbench.sendText(text, "followUp");
      return outcome.kind !== "failed";
    },
    updateModelContext: (update) => {
      const store = widgetModelContextRef.current;
      store.delete(update.uri);
      store.set(update.uri, update);
      if (store.size > 16) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
    },
  }), [workbench, readOnly]);

  return (
    <BranchContext.Provider value={scope}>
    <McpAppHostBridgeContext.Provider value={mcpAppBridge}>
    <section className="conversation" aria-label="Conversation" ref={section}>
      <header className="layer-bar top conversation-header">
        <ShowSidebar />
        {!wide && (
          <button className="circle-button" onClick={onShowChats} aria-label="Chats menu"><Icon name="menu" /></button>
        )}
        {project && <ProjectLink className="conversation-project" project={project} />}
        <h1 className="conversation-title" title={title} aria-label={title}>{title}<SessionDetails session={session} /></h1>
        {trouble ? <span className="host-trouble" role="status">{trouble}</span> : null}
        <BranchPicker key={sessionKey} />
        <button className="circle-button" onClick={onToggleInfo} aria-label="Chat info"><Icon name="info" /></button>
        <WorkspaceControls />
      </header>
      {!readOnly && focus?.cursor === "end" && focus.notice && <BranchNotice key={"notice-" + sessionKey} notice={focus.notice} />}
      {readOnly && <SavedVersion key={sessionKey} workbench={workbench} />}

      <div className="transcript" ref={scroller} onScroll={onScroll} onWheel={onWheel}
        onTouchStart={onTouchStart} onTouchMove={onTouchMove} data-testid="transcript">
        <div className="transcript-column">
          {history.kind === "loadingOlder" ? <p className="history-note">Loading earlier messages…</p> : null}
          {hiddenTop > 0 || (history.kind === "loaded" && history.hasOlder) ? (
            <button className="history-note link" onClick={() => {
              if (!session) return;
              const element = scroller.current;
              if (element) {
                following.current = false;
                pendingSendScroll.current = false;
                setShowJump(true);
                anchor.current = findAnchor(element);
              }
              if (!revealOlder()) void workbench.loadOlderHistory(session.sessionId);
            }}>Load earlier messages</button>
          ) : null}
          {history.kind === "failed" ? (
            <p className="history-note warning">Could not read this chat: {history.message} <button className="link" onClick={() => session && void workbench.openChat(session.sessionId)}>Try again</button></p>
          ) : null}
          {history.kind === "loading" && empty ? <p className="history-note">Loading the chat…</p> : null}

          {!readOnly && empty && !startingPrompts.length && history.kind !== "loading" ? (
            assistant ? <AssistantWelcome workbench={workbench} resolving={resolvingAssistant} /> : <div className="empty-chat">
              <AxoMascot className="empty-chat-mascot" />
              <h2>{coordinator ? "What should we coordinate?" : "What are we working on?"}</h2>
              <p>{session ? "Nothing here yet." : !host ? "Pair a host to start chatting." : host.status === "online" ? (coordinator ? "Send a message to start this project’s coordinator." : "Send a message to start a chat.") : "Your host is offline."}</p>
            </div>
          ) : null}

          {answers?.before && hiddenTop === 0 && <button className="history-note link"
            onClick={() => workbench.loadEarlierAnswers()}>Load earlier answers</button>}
          <HoldRow.Provider value={holdRow}><ConversationRows key={sessionKey} feed={feed} hiddenTop={hiddenTop}
            answers={answers?.entries} epoch={chat?.epoch} hasOlder={!!chat?.older} through={readOnly ? transcript?.lastCursor : undefined}
            dismiss={dismiss} onLayout={syncLayout} /></HoldRow.Provider>
          {requests.map(question => <ElicitationCard inline key={question.elicitation.id} question={question}
            canAnswer={online && !chat?.cached && workbench.link === "connected"}
            onAnswer={(action, values, content) => void workbench.answerQuestion(question.elicitation.id, action, values, content)} />)}
          {startingPrompts.map(prompt => <PendingView key={prompt.id} prompt={prompt}
            onDismiss={() => workbench.dismissStartingPrompt(prompt.id)} />)}
          {!readOnly && (working || awaitingReply) ? (
            <div className="agent-activity" data-testid="agent-activity">
              <span className="agent-activity-icon"><Icon name="sparkles" size={18} /></span>
              <span className="agent-activity-title">{activityTitle}</span>
              <span className="spacer" />
              <span className="spinner" aria-hidden="true" />
              <button className="plain-icon-button agent-activity-stop" onClick={() => stopReply()}
                disabled={!canStop} aria-label="Stop the reply">
                <Icon name="closeCircle" size={22} />
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <footer className="layer-bar bottom conversation-footer" ref={footer}>
        {workbench.failure ? (
          <div className="chat-failure" role="alert">
            <span>{workbench.failure}</span>
            <button className="plain-icon-button" onClick={() => workbench.dismissFailure()} aria-label="Dismiss"><Icon name="close" size={14} /></button>
          </div>
        ) : null}
        {/* What waits for the person sits above the message box, not at the end of the transcript:
            it holds the agent up, so it is seen wherever the reader is in the history (RFD0029). */}
        {!readOnly && session && transcript?.question && canAnswerQuestionHere(transcript.question) ? (
          <div className="footer-questions" aria-label="Waiting for you">
            {transcript?.question ? (
              <QuestionCard
                question={transcript.question}
                canAnswer={online && !chat?.cached}
                onAnswer={answer => void workbench.answer(session.sessionId, answer)}
              />
            ) : null}
          </div>
        ) : null}
        {showJump || hasQueuedBacklog ? (
          <button className={hasNew ? "jump-button with-label" : "jump-button"} onClick={jumpToEnd}
            aria-label={hasNew ? "Jump to new message" : "Jump to latest"}>
            <Icon name="arrowDown" size={18} />{hasNew ? <span>Jump to new message</span> : null}
          </button>
        ) : null}
        {workbench.hostFork ? <HostForkDialog workbench={workbench} fork={workbench.hostFork} /> : null}
        {!readOnly && <Composer
          workbench={workbench}
          dictation={dictation}
          placeholder={!host ? "Choose a host to start a draft" : "Message Axo"}
          canCompose={canCompose}
          autoFocus={visible && !focusBlocked && !projects.dialogOpen && !workbench.hostFork}
          projectId={project?.id ?? projects.activeId}
          canSend={online && workbench.canSubmit && (!workbench.newProjectId || (projects.loaded && !!project && !project.archived))}
          onSend={delivery => void send(delivery)}
          onEscape={stopReply}
          onApps={onApps}
        />}
      </footer>
    </section>
    </McpAppHostBridgeContext.Provider>
    </BranchContext.Provider>
  );
}

function AssistantWelcome({ workbench, resolving }: { workbench: ChatWorkbench; resolving: boolean }) {
  const host = workbench.openHost;
  return (
    <div className="empty-chat assistant-welcome">
      <AxoMascot className="empty-chat-mascot" loading={resolving && !workbench.assistantError} />
      <h2>Ask Axo</h2>
      {resolving ? workbench.assistantError
        ? <p role="alert">{workbench.assistantError} <button className="link" onClick={() => workbench.openAssistant()}>Try again</button></p>
        : <p role="status">Opening your assistant…</p>
        : !host ? <p>Pair a host to start your assistant.</p>
        : <>
          <p>Check on your projects or send work to a coordinator.</p>
          <p>Axo runs on <strong>{host.label}</strong> and uses Axo MCP to reach your projects.</p>
        </>}
    </div>
  );
}

/** The most a message can be: the Mac takes up to 16,000 bytes of text. */
const encoder = new TextEncoder();

/**
 * The message box, as on the phone: one card, the words on top and a bar under them with + (photos,
 * files, the camera, plugins) on the left and the Mac, voice and Send on the right. It grows with
 * the words. While listening the box becomes the listening bar. With a keyboard, Enter sends and
 * Shift-Enter starts a new line; on a touch screen Return starts a new line and Send sends.
 */
function Composer({ workbench, dictation, placeholder, canCompose, autoFocus, projectId, canSend, onSend, onEscape, onApps }: {
  workbench: ChatWorkbench;
  dictation: DraftDictation | null;
  placeholder: string;
  canCompose: boolean;
  autoFocus: boolean;
  projectId: string | null;
  canSend: boolean;
  onSend: (delivery: Delivery) => void;
  /** Escape with nothing to cancel: stops the reply. */
  onEscape: () => void;
  onApps?: () => void;
}) {
  const { revision: focusRevision, keyboardNavigation } = useComposerFocus();
  const draft = workbench.draft();
  const newSession = workbench.selection?.kind === "new" && !workbench.isAssistant;
  const files = workbench.attachments();
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const photoPicker = useRef<HTMLInputElement>(null);
  const cameraPicker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const hasDraft = draft.trim().length > 0 || files.length > 0;
  const skill = workbench.draftSkill;
  const projects = useProjects();
  const project = workbench.newProjectId ? projects.projects.find(p => p.id === workbench.newProjectId) : undefined;
  const bytes = encoder.encode(skill ? skillPrompt(skill, draft) : draft).length;
  const tooLong = bytes > maxMessageBytes;
  const agentReady = workbench.selection?.kind !== "new" || workbench.availableCodingAgents?.includes(workbench.newChatAgent) === true;
  const ready = canCompose && canSend && agentReady && workbench.canSendDraft && !tooLong;
  const attach = (list: FileList | null) => {
    if (!list?.length) return;
    workbench.attach([...list].map(file => ({ file, name: file.name || "pasted image" })));
  };
  /** Where the caret goes once a paste is in, after React has put the new words in the box. */
  const caret = useRef<number | null>(null);
  useSyncExternalStore(dictation?.voice.subscribe ?? noSubscribe, dictation?.voice.getVersion ?? zero);
  const voice = dictation?.forSelection ?? null;
  const voiceState = voice?.state.kind ?? "idle";
  const listening = voiceState === "listening" || voiceState === "finishing";

  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const fit = () => {
      element.style.height = "auto";
      element.style.height = `${Math.min(element.scrollHeight, 220)}px`;
    };
    fit();
    // Project selection can mount a split workspace before it measures its mobile width.
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    observer.observe(element);
    if (caret.current !== null) {
      element.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
    return () => observer.disconnect();
  }, [draft, listening]);

  const draftKey = workbench.selectedDraftKey;
  const navigation = workbench.navigationRevision;
  useEffect(() => {
    if (!autoFocus || !canCompose || listening || workbench.readOnly) return;
    // Taps must not summon the OS keyboard; an explicit hardware-keyboard shortcut may.
    if (window.matchMedia("(pointer: coarse)").matches && !keyboardNavigation()) return;
    const input = field.current;
    if (!input || input.closest("[inert]")) return;
    const dialogs = document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], [aria-modal="true"]');
    if ([...dialogs].some(dialog => dialog.getClientRects().length)) return;
    // Keep inline edits and elicitation forms in control, even if their button has focus.
    const editors = document.querySelectorAll<HTMLElement>(
      '.branch-edit textarea, .queue-row textarea, .elicitation-card input, .elicitation-card textarea, .elicitation-card select, .question-input input',
    );
    if ([...editors].some(editor => editor.getClientRects().length && !editor.closest("[inert]"))) return;
    const active = document.activeElement;
    if (active !== input && active?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    // Initial route resolution must not undo an explicit sidebar keyboard toggle.
    if (active?.getAttribute("aria-controls") === "chat-sidebar") return;
    // Bare `[`/`]` navigation deliberately leaves focus in the sidebar for repeated presses.
    if (chatList.suppressComposerFocus) return;
    field.current?.focus({ preventScroll: true });
  }, [draftKey, navigation, projectId, focusRevision, autoFocus, canCompose, listening, workbench, keyboardNavigation]);

  // Both menus use the agent's command list. A skill can appear anywhere the caret is typing.
  const session = workbench.selectedSession;
  const queueByDefault = workbench.defaultDelivery === "followUp";
  const preference = { enabled: workbench.queueWhenBusy, toggle: () => workbench.toggleQueuing() };
  const [position, setPosition] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  const readPosition = (input: HTMLTextAreaElement) => {
    setPosition(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
  };
  useEffect(() => {
    const input = field.current;
    if (!input) return;
    // Native selection changes include touch handles and programmatic caret movement.
    const sync = () => { if (document.activeElement === input) readPosition(input); };
    input.addEventListener("selectionchange", sync);
    return () => input.removeEventListener("selectionchange", sync);
  }, [listening]);
  const token = position === null ? null : skillQuery(draft, position, position);
  const source = token ? workbench.skillSourceId : session?.sessionId;
  const kind = token ? "skill" : "slash";
  const query = token ? token.query : session ? slashQuery(draft) : null;
  const menuKey = query === null ? null : [draftKey, kind, token?.start, query].join("/");
  const menuOpen = !!source && query !== null && menuKey !== dismissed && token?.query !== skill && canSend && !listening;
  const commands = source ? workbench.peekChat(source)?.commands ?? null : null;
  const matches = menuOpen && commands?.kind === "loaded"
    ? (token ? matchingSkills : matchingCommands)(commands.items, query) : [];
  const active = Math.max(0, Math.min(highlighted, matches.length - 1));
  useEffect(() => {
    if (menuOpen && source) void workbench.loadCommands(source);
  }, [menuOpen, source, kind]);
  useEffect(() => {
    setHighlighted(0);
    setDismissed(null);
  }, [menuKey]);
  const replaceText = (text: string, next: number) => {
    setPosition(next);
    if (text === draft) field.current?.setSelectionRange(next, next);
    else {
      caret.current = next;
      workbench.setDraft(text);
    }
  };
  const pickCommand = (command: (typeof matches)[number]) => {
    if (token) {
      const name = skillName(command);
      const chosen = insertSkill(draft, token, name);
      replaceText(chosen.text, chosen.caret);
      workbench.chooseSkill(name);
      setDismissed(menuKey);
    } else {
      const text = withCommand(command);
      replaceText(text, text.length);
    }
    field.current?.focus({ preventScroll: true });
  };

  const submit = (delivery: Delivery) => {
    if (!ready) return;
    onSend(delivery);
    field.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (menuOpen && matches.length && plain) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setHighlighted(previous => (previous + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        setHighlighted(event.key === "Home" ? 0 : matches.length - 1);
        return;
      }
      if ((event.key === "Enter" && !touchTyping()) || event.key === "Tab") {
        event.preventDefault();
        pickCommand(matches[active]!);
        return;
      }
    }
    if (menuOpen && token && plain && event.key === "Enter" && !touchTyping() && (!commands || commands.kind === "loading")) {
      event.preventDefault();
      return;
    }
    if (menuOpen && event.key === "Escape") {
      event.preventDefault();
      setDismissed(menuKey);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !touchTyping()) {
      event.preventDefault();
      // ⌘↵ steers and ⌥↵ follows up regardless of the default.
      submit(event.metaKey || event.ctrlKey ? "steer" : event.altKey ? "followUp" : workbench.defaultDelivery);
    } else if (event.key === "Escape" && !hasDraft) {
      event.preventDefault();
      onEscape();
    }
  };

  // Pasted files are attached; pasted words go in as plain text where the caret is.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (event.clipboardData.files.length) {
      event.preventDefault();
      attach(event.clipboardData.files);
      return;
    }
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!text) return;
    event.preventDefault();
    const element = event.currentTarget;
    const start = element.selectionStart ?? draft.length;
    const end = element.selectionEnd ?? draft.length;
    replaceText(draft.slice(0, start) + text + draft.slice(end), start + text.length);
  };

  return (
    <div className="composer-stack">
      {workbench.newProjectId && (!projects.loaded || !project || project.archived) && (
        <p role="status" className="composer-note">{projects.error || (projects.loaded
          ? "This project is archived or unavailable. Your draft is saved." : "Loading project…")}</p>
      )}
      {voice ? <VoiceStatusCard voice={voice} /> : null}
      {tooLong ? <p className="composer-note" role="status">Too long to send: {bytes.toLocaleString()} of {maxMessageBytes.toLocaleString()} bytes.</p> : null}
      {files.length ? (
        <ul className="composer-files" aria-label="Attached files">
          {files.map(file => <AttachmentChip key={file.id} file={file} onRemove={() => workbench.detach(file.id)} onRetry={() => workbench.retryAttachment(file.id)} />)}
        </ul>
      ) : null}
      {menuOpen ? (
        <CompletionMenu kind={kind} recent={!session} replacing={skill} state={commands} matches={matches}
          highlighted={active} onHighlight={setHighlighted} onPick={pickCommand} />
      ) : null}
      <QueuedMessages workbench={workbench} preference={preference} />
      {voice && listening ? <VoiceListeningBar voice={voice} canSend={canSend} /> : (
        <div className={newSession ? "new-session-composer" : undefined}>
        {newSession && <NewSessionPicker workbench={workbench} />}
        <form className={dragging ? "composer dragging" : "composer"} onSubmit={event => {
          event.preventDefault();
          submit(workbench.defaultDelivery);
        }}
        onDragOver={event => {
          if (!canCompose || !event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={event => {
          if (!canCompose) return;
          event.preventDefault();
          setDragging(false);
          attach(event.dataTransfer.files);
        }}>
          {skill ? (
            <button type="button" className="skill-selected" aria-label={`Remove $${skill} and keep the text`}
              title="Remove the skill and keep the text" onClick={() => { workbench.chooseSkill(null); field.current?.focus(); }}>
              <Icon name="skill" size={14} /><span>${skill}</span><Icon name="close" size={12} />
            </button>
          ) : null}
          <textarea
            ref={field}
            rows={1}
            value={draft}
            placeholder={placeholder}
            aria-label="Message"
            aria-controls={menuOpen ? `${kind}-menu` : undefined}
            aria-autocomplete="list"
            aria-activedescendant={menuOpen && matches.length ? `${kind}-${active}` : undefined}
            enterKeyHint={touchTyping() ? "enter" : "send"}
            disabled={!canCompose}
            onChange={event => { readPosition(event.currentTarget); workbench.setDraft(event.currentTarget.value); }}
            onSelect={event => readPosition(event.currentTarget)}
            onFocus={event => readPosition(event.currentTarget)}
            onBlur={() => setPosition(null)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <input ref={picker} type="file" multiple hidden onChange={event => {
            attach(event.target.files);
            event.target.value = "";
          }} />
          <input ref={photoPicker} type="file" accept="image/*,video/*" multiple hidden onChange={event => {
            attach(event.target.files);
            event.target.value = "";
          }} />
          <input ref={cameraPicker} type="file" accept="image/*" capture="environment" hidden onChange={event => {
            attach(event.target.files);
            event.target.value = "";
          }} />
          <div className="composer-toolbar">
            <AddMenu disabled={!canCompose} onPick={choice => {
              if (choice === "camera") cameraPicker.current?.click();
              else if (choice === "photos") photoPicker.current?.click();
              else if (choice === "files") picker.current?.click();
              else onApps?.();
            }} plugins={Boolean(onApps)} />
            {!newSession && <HostPicker workbench={workbench} />}
            <AgentPicker workbench={workbench} />
            <ModelPicker workbench={workbench} session={session} disabled={!canSend || workbench.isSending || !!workbench.projectModel} />
            <button type="button" className="round-button composer-mic"
              disabled={!canCompose || (dictation !== null && !voice) || Boolean(voice?.isBusy) || voiceState === "needsDownload"} aria-disabled={!dictation || undefined}
              onClick={() => void voice?.start()} aria-label={dictation ? "Talk" : dictationUnavailable}
              title={!dictation ? dictationUnavailable : voice ? "Dictate on this device" : "Finishing dictation in another chat"}>
              <Icon name={voice ? "mic" : "micSlash"} size={20} />
            </button>
            <SendButton ready={ready} onSend={submit} preference={preference} queueByDefault={queueByDefault} />
          </div>
        </form>
        </div>
      )}
    </div>
  );
}

const noSubscribe = () => () => {};

type AddChoice = "camera" | "photos" | "files" | "plugins";

/**
 * The box's +: a menu above it of what can go with a message. The camera only where there is one
 * to point (a touch screen); plugins open Settings › Apps. Arrow keys move, Enter picks, Escape
 * closes.
 */
function AddMenu({ disabled, plugins, onPick }: { disabled: boolean; plugins: boolean; onPick: (choice: AddChoice) => void }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const choices: { id: AddChoice; label: string; icon: Parameters<typeof Icon>[0]["name"] }[] = [
    ...(touchTyping() ? [{ id: "camera" as const, label: "Camera", icon: "camera" as const }] : []),
    { id: "photos", label: "Photos", icon: "photo" },
    { id: "files", label: "Files", icon: "folder" },
    ...(plugins ? [{ id: "plugins" as const, label: "Integrations", icon: "plug" as const }] : []),
  ];
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
  };
  return (
    <div className="add-menu-anchor">
      <button ref={button} type="button" className="round-button add-button" disabled={disabled}
        aria-label="Add photos, files and more" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="plus" size={20} />
      </button>
      {open ? (
        <div ref={menu} className="add-menu" role="menu" aria-label="Add" onKeyDown={onKeyDown}>
          {choices.map(choice => (
            <button key={choice.id} type="button" role="menuitem" className="add-menu-item" onClick={() => {
              setOpen(false);
              onPick(choice.id);
            }}>
              <span className="add-menu-well"><Icon name={choice.icon} size={20} /></span>
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A file in the message box: a thumbnail for an image, its name otherwise, and how it is going. */
function AttachmentChip({ file, onRemove, onRetry }: { file: DraftAttachment; onRemove: () => void; onRetry: () => void }) {
  const preview = useObjectUrl(file.mimeType.startsWith("image/") && file.mimeType !== "image/heic" ? file.file : null);
  const recording = isVoiceMessage(file);
  const status = file.state === "uploading" ? file.progress : file.state === "failed" ? file.error ?? "Upload failed" : formatBytes(file.size);
  return (
    <li className={`composer-file ${file.state}${recording ? " composer-recording" : ""}`} title={`${file.name} · ${status}`}>
      {recording ? null : preview ? <img src={preview} alt="" /> : <span className="composer-file-icon"><Icon name="doc" size={18} /></span>}
      <span className="composer-file-text">
        {recording ? <RecordingPlayer recording={file.file} preview /> : <span className="composer-file-name">{file.name}</span>}
        {recording && file.state === "ready" ? null :
          <small>{file.state === "uploading" ? <span className="spinner" aria-hidden="true" /> : null}{status}</small>}
      </span>
      {file.state === "failed" && file.size <= ASSET_LIMITS.assetBytes
        ? <button type="button" onClick={onRetry} aria-label={`Retry ${file.name}`}>Retry</button> : null}
      <button type="button" className="plain-icon-button" onClick={onRemove} aria-label={`Remove ${file.name}`}><Icon name="close" size={13} /></button>
    </li>
  );
}

/** An object URL for `blob` while the component shows it. */
function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const created = URL.createObjectURL(blob);
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [blob]);
  return blob ? url : null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Which Mac the chat is on. On a new chat it is the choice of where to start it: tap, pick a Mac,
 * send. On a chat already going it only says where it is.
 */
function HostPicker({ workbench }: { workbench: ChatWorkbench }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const host = workbench.openHost;
  const drafting = workbench.selection?.kind === "new";
  useEffect(() => { setOpen(false); }, [workbench.selection]);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("keydown", escape); };
  }, [open]);
  if (!host) return null;
  const face = (
    <>
      <Icon name={hostIcon(host)} size={15} />
      <span className="host-picker-label">{host.label}</span>
      <span className={`mac-dot ${host.status}`} aria-hidden="true" />
    </>
  );
  if (!drafting && (workbench.isAssistant || !workbench.hosts.some(candidate => candidate.hostId !== host.hostId && candidate.status === "online"))) return <div className="host-picker">
    <span className="host-picker-button static" role="img" aria-label={`Host: ${host.label}`} title={host.label}>{face}</span>
  </div>;
  return (
    <div className="host-picker" ref={root}>
      <button type="button" className="host-picker-button" aria-haspopup="menu" aria-expanded={open}
        aria-label={`Host: ${host.label}`} title={drafting ? "Choose the computer to start this chat on" : "Fork to another computer"} onClick={() => setOpen(!open)}>
        {face}<Icon name="chevronDown" size={11} />
      </button>
      {open ? (
        <div className="host-menu" role="menu" aria-label={drafting ? "Start on" : "Fork to"}>
          {workbench.hosts.map(candidate => (
            <button key={candidate.hostId} type="button" role="menuitemradio" aria-checked={candidate.hostId === host.hostId}
              className="host-menu-item" disabled={candidate.status !== "online"}
              onClick={() => {
                root.current?.querySelector("button")?.focus();
                workbench.chooseHost(candidate.hostId);
                setOpen(false);
              }}>
              <Icon name={candidate.hostId === host.hostId ? "check" : hostIcon(candidate)} size={15} />
              <span className="host-picker-label">{candidate.label}</span>
              <small>{candidate.status === "online" ? "Online" : "Offline"}</small>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function HostForkDialog({ workbench, fork }: { workbench: ChatWorkbench; fork: NonNullable<ChatWorkbench["hostFork"]> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const folderField = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const detailId = useId();
  const [folder, setFolder] = useState("");
  const stage = fork.stage;
  const sending = stage.kind === "sending";
  const decision = stage.kind === "ready" ? stage.plan.decision : null;
  const chosen = stage.kind === "ready" ? stage.chosen : undefined;
  const canConfirm = stage.kind === "uncertain" || decision?.kind === "keep" || (decision?.kind === "choose" && chosen !== undefined);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const showFolder = fork.needsFolder && stage.kind === "ready" && decision?.kind !== "unavailable";
  useLayoutEffect(() => { if (showFolder) folderField.current?.focus(); }, [showFolder]);
  return (
    <dialog ref={dialog} className="alert fork-dialog" aria-labelledby={titleId} aria-describedby={detailId}
      onCancel={event => { event.preventDefault(); workbench.cancelHostFork(); }}>
      <form onSubmit={event => { event.preventDefault(); void workbench.confirmHostFork(folder); }}>
        <div className="alert-copy">
          <h2 id={titleId}>Do you want to fork this session to {fork.destination}?</h2>
          <p id={detailId}>This copies the chat history into a separate session. Project files are not copied.</p>
          {fork.error ? <p className="fork-error" role="alert">{fork.error}</p> : null}
          {stage.kind === "planning" ? <p className="fork-plan" role="status">Checking compatible coding agents…</p> : null}
          {decision?.kind === "keep" ? <p className="fork-plan">Continue with <BrandIcon name={decision.agent} size={14} />{agentLabel(decision.agent)}.</p> : null}
          {decision?.kind === "choose" ? (
            <label className="fork-folder">
              Choose a coding agent on {fork.destination}
              <select value={chosen ?? ""} onChange={event => {
                const choice = decision.agents.find(agent => agent === event.target.value);
                if (choice) workbench.chooseHostForkAgent(choice);
              }}>
                <option value="" disabled>Select a coding agent</option>
                {decision.agents.map(agent => <option key={agent} value={agent}>{agentLabel(agent)}</option>)}
              </select>
            </label>
          ) : null}
          {decision?.kind === "unavailable" ? (
            <p className="fork-plan">No compatible coding agent is available on {fork.destination}. Cancel and choose another host.</p>
          ) : null}
          {stage.kind === "uncertain" ? (
            <p className="fork-plan">The destination may already have created the fork. Retry the same request to confirm.</p>
          ) : null}
          {showFolder ? (
            <label className="fork-folder">
              Destination folder on {fork.destination}
              <input ref={folderField} value={folder} onChange={event => setFolder(event.target.value)}
                placeholder="Absolute folder path" required spellCheck={false} />
            </label>
          ) : null}
        </div>
        <div className="alert-buttons">
          <button type="button" autoFocus disabled={sending} onClick={() => workbench.cancelHostFork()}>Cancel</button>
          {stage.kind === "planFailed" ? (
            <button type="button" onClick={() => workbench.retryHostForkPlan()}>Check again</button>
          ) : decision?.kind !== "unavailable" ? (
            <button type="submit" disabled={!canConfirm}>{sending ? "Forking…" : stage.kind === "uncertain" ? "Retry fork" : "Fork session"}</button>
          ) : null}
        </div>
      </form>
    </dialog>
  );
}

/**
 * An existing Session shows its agent; only a new chat can choose another.
 */
function AgentPicker({ workbench }: { workbench: ChatWorkbench }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const drafting = workbench.selection?.kind === "new";
  const host = workbench.openHost;
  useEffect(() => {
    if (drafting) void workbench.refreshAvailableCodingAgents();
  }, [drafting, host?.hostId, host?.hostGeneration, workbench.link, workbench]);
  useEffect(() => {
    const close = (event: PointerEvent) => { if (menu.current && !menu.current.contains(event.target as Node)) menu.current.open = false; };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, []);
  if (!drafting) {
    const agent = workbench.selectedSession?.agent;
    const label = agentLabel(agent);
    return <span className="agent-picker agent-badge" role="img" aria-label={`Agent: ${label}`} title={agent ? label : "Agent unknown"}>
      {agent ? <BrandIcon name={agent} /> : <Icon name="sparkles" size={15} />}
      <span className="agent-picker-label">{agent ? label : "Agent"}</span>
    </span>;
  }
  const agents = workbench.availableCodingAgents;
  if (workbench.agentCatalogFailure) return <button type="button" onClick={() => void workbench.refreshAvailableCodingAgents()}>{workbench.agentCatalogFailure}</button>;
  if (agents && workbench.projectModel) {
    const agent = workbench.projectModel.agent;
    if (!agents.includes(agent)) return <span className="agent-picker-status" role="alert">
      {agentLabel(agent)} unavailable. Change machine or project settings.
    </span>;
    return <span className="agent-picker agent-badge" title="From project settings">
      <BrandIcon name={agent} /><span className="agent-picker-label">{agentLabel(agent)}</span>
    </span>;
  }
  if (agents === null || agents.length === 0) return <span className="agent-picker-status">{agents === null ? "Checking agents…" : "No coding agents available"}</span>;
  return <details className="agent-picker" ref={menu} onKeyDown={event => {
    if (event.key === "Escape" && menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus(); }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (menu.current) menu.current.open = true;
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
  }}>
    <summary aria-label="Agent"><BrandIcon name={workbench.newChatAgent} /><span className="agent-picker-label">{agentLabel(workbench.newChatAgent)}</span><Icon name="chevronDown" size={12} /></summary>
    <div role="menu" aria-label="Coding agents">{agents.map(agent => <button type="button" role="menuitemradio" aria-checked={agent === workbench.newChatAgent} key={agent}
      onClick={() => { workbench.chooseAgent(agent); if (menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus(); } }}>
      <BrandIcon name={agent} />{agentLabel(agent)}
    </button>)}</div>
  </details>;
}

/**
 * Scrolls only when the view is not there already. Setting the scroll position at all, even to
 * where it is, ends the momentum of a fling on macOS and iOS, so the view would stop dead.
 */
function setScrollTop(scroller: HTMLElement, top: number): boolean {
  const target = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
  if (Math.abs(scroller.scrollTop - target) < 1) return false;
  scroller.scrollTop = target;
  return true;
}

function scrollToEnd(scroller: HTMLElement): boolean {
  return setScrollTop(scroller, scroller.scrollHeight);
}

/** Whether an ancestor between `target` and `scroller` can scroll upward on its own. */
function hasNestedUpwardScroller(target: EventTarget | null, scroller: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== scroller) {
    if (node instanceof HTMLElement && node.scrollTop > 0 && node.scrollHeight > node.clientHeight + 1) {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return true;
    }
    node = node.parentElement;
  }
  return false;
}

type HeldAnchor = { element: Element; offset: number };

interface DomAnchorCandidate extends AnchorCandidate {
  element: Element;
}

type ScrollAnchor = ScrollAnchorSnapshot<DomAnchorCandidate>;

/** Keep enough visible fallback rows to survive top tool-group merges/collapses during prepend. */
const MAX_ANCHOR_CANDIDATES = 8;

function rowIdentity(element: Element): string | null {
  return element.getAttribute("data-row-id") ?? element.getAttribute("data-record");
}

/** Whether `items` now has older rows prepended ahead of the previously first row id. */
function hasPrependedBefore(items: readonly FeedItem[], prevFirstId: string | null): boolean {
  if (prevFirstId === null || items[0]?.id === prevFirstId) return false;
  for (let index = 1; index < items.length; index++) {
    if (items[index]?.id === prevFirstId) return true;
  }
  return false;
}

/** The visible non-note rows starting at the top of the transcript, with document-space offsets. */
function findAnchor(scroller: HTMLElement): ScrollAnchor | null {
  const top = scroller.getBoundingClientRect().top;
  const column = scroller.firstElementChild;
  if (!column) return null;
  const scrollTop = scroller.scrollTop;
  const candidates: DomAnchorCandidate[] = [];
  for (const element of Array.from(column.children)) {
    if (element.classList.contains("history-note")) continue;
    const box = element.getBoundingClientRect();
    if (box.height <= 0 || box.bottom <= top) continue;
    const offset = box.top - top;
    candidates.push({
      element,
      rowId: rowIdentity(element),
      offset,
      docTop: scrollTop + offset,
    });
    if (candidates.length >= MAX_ANCHOR_CANDIDATES) break;
  }
  if (!candidates.length) return null;
  return { candidates, scrollTop, scrollHeight: scroller.scrollHeight };
}

/** Restores a reader's scroll position after rows or notes change above the viewport. */
function restoreScrollAnchor(scroller: HTMLElement, anchor: ScrollAnchor | null, allowHeightFallback: boolean): boolean {
  const column = scroller.firstElementChild;
  if (!anchor || !column) return false;
  const scrollerTop = scroller.getBoundingClientRect().top;
  let byRowId: Map<string, Element> | null = null;
  const shift = computeAnchorShift(
    anchor,
    scroller.scrollTop,
    scroller.scrollHeight,
    candidate => {
      if (candidate.element.isConnected && column.contains(candidate.element)) {
        const box = candidate.element.getBoundingClientRect();
        if (box.height > 0) return box.top - scrollerTop;
      }
      if (candidate.rowId !== null) {
        if (!byRowId) {
          byRowId = new Map();
          for (const child of Array.from(column.children)) {
            const id = rowIdentity(child);
            if (id !== null && !byRowId.has(id)) byRowId.set(id, child);
          }
        }
        const replacement = byRowId.get(candidate.rowId);
        if (replacement) {
          const box = replacement.getBoundingClientRect();
          if (box.height > 0) return box.top - scrollerTop;
        }
      }
      return null;
    },
    allowHeightFallback,
  );
  if (Math.abs(shift) < 1) return false;
  return setScrollTop(scroller, scroller.scrollTop + shift);
}

/** Keeps an explicitly toggled row pinned to its exact viewport Y position (HoldRow). */
function restoreHeldAnchor(scroller: HTMLElement, held: HeldAnchor | null): boolean {
  if (!held || !held.element.isConnected) return false;
  const offset = held.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return setScrollTop(scroller, scroller.scrollTop + offset - held.offset);
}

/** The rows of a chat that does not exist yet: none. */
const noFeed = new ConversationFeed(false);

/**
 * The conversation's rows, as the feed keeps them: rendered when a row is added or removed, and
 * not when the conversation around them renders, nor when one of them changes.
 */
/** Expiry can happen without another host event. Only arm a timer for the next deadline. */
function useInlineRequests(workbench: ChatWorkbench, hostId?: string, sessionId?: string) {
  const [, refresh] = useState(0);
  const now = Date.now();
  const requests = sessionId ? workbench.questions(sessionId)
    .filter(q => q.hostId === hostId && q.elicitation.expiresAt > now)
    .sort((a, b) => a.elicitation.createdAt - b.elicitation.createdAt) : [];
  const deadline = Math.min(...requests.map(q => q.elicitation.expiresAt));
  useEffect(() => {
    // An open-ended request uses a far-future date for older clients. A browser
    // timer would overflow and immediately fire for such a deadline.
    const delay = deadline - Date.now();
    if (delay > 2_147_483_647) return;
    const timer = setTimeout(() => refresh(n => n + 1), Math.max(0, delay));
    return () => clearTimeout(timer);
  }, [deadline]);
  return requests;
}

const ConversationRows = memo(function ConversationRows({ feed, hiddenTop, dismiss, answers, epoch, hasOlder, through, onLayout }: {
  feed: ConversationFeed; hiddenTop: number; dismiss: (id: string) => void;
  answers?: ElicitationHistoryEntry[]; epoch?: number | null; hasOlder: boolean; through?: number;
  onLayout: () => void;
}) {
  const feedVersion = useSyncExternalStore(feed.subscribe, feed.getVersion);
  useLayoutEffect(() => { onLayout(); }, [feedVersion, hiddenTop, onLayout]);
  const start = Math.min(hiddenTop, Math.max(0, feed.items.length - INITIAL_VISIBLE_ROWS));
  const visible = start > 0 ? feed.items.slice(start) : feed.items;
  const scope = useContext(BranchContext);
  const trails = new Map<number, Split[]>();
  for (const split of scope?.history.splits.values() ?? []) {
    const index = rowAt(feed.items, split.cursor);
    if (index === -1 && (start !== 0 || (scope?.history.current && scope.workbench.peekChat(scope.history.current.sessionId)?.older))) continue;
    if (!trails.has(index)) trails.set(index, []);
    trails.get(index)!.push(split);
  }
  // Tie the decision to the work that prompted it, even when the tool result is hidden.
  const decisions = new Map<number, ElicitationHistoryEntry[]>();
  for (const entry of answers ?? []) {
    if (entry.epoch !== (epoch ?? 1) || (through !== undefined && entry.cursor > through)) continue;
    const index = rowAt(feed.items, entry.cursor);
    if (index < start && !(index === -1 && start === 0 && !hasOlder)) continue;
    if (!decisions.has(index)) decisions.set(index, []);
    decisions.get(index)!.push(entry);
  }
  const at = (index: number) => <>
    {decisions.get(index)?.map(entry => <ElicitationHistoryRow key={entry.question.id} entry={entry} />)}
    {trails.get(index)?.map(split => <BranchTrails key={split.cursor} split={split} />)}
  </>;
  return <>{at(-1)}{visible.map((item, index) => <Fragment key={item.id}>
    <RowView item={item} dismiss={dismiss} onLayout={onLayout} />
    {at(index + start)}
  </Fragment>)}</>;
});

/** One row: rendered when its own row changes (a reply's words coming out), and only then. */
const RowView = memo(function RowView({ item, dismiss, onLayout }: { item: FeedItem; dismiss: (id: string) => void; onLayout: () => void }) {
  const version = useSyncExternalStore(item.subscribe, item.getVersion);
  useLayoutEffect(() => { if (version > 0) onLayout(); }, [version, onLayout]);
  const row = item.row;
  if (row.kind === "waiting") return <PendingView prompt={row.prompt} onDismiss={() => dismiss(row.prompt.id)} />;
  return <MessageView message={row.message} working={row.working} live={row.live} enter={row.enter}
    revealed={row.reveal ? item.revealed ?? 0 : null} fade={row.reveal?.fade ?? false} group={row.group} />;
});

/** Typing on a touch screen, where Return has to be how a new line goes in. */
const touchTyping = () => window.matchMedia("(pointer: coarse)").matches;
const zero = () => 0;

/** While recording, the message box becomes a waveform with Cancel, Stop and Send. */
function VoiceListeningBar({ voice, canSend }: { voice: VoicePrompt; canSend: boolean }) {
  const finishing = voice.state.kind === "finishing";

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        voice.cancel();
      } else if (event.key === "Enter" && !finishing && !event.defaultPrevented
        && !(event.target instanceof HTMLElement && event.target.closest("button, input, textarea, select, [contenteditable]"))) {
        event.preventDefault();
        void voice.finish(canSend ? "send" : "draft");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [voice, finishing, canSend]);

  return (
    <div className="composer voice-listening" role="group" aria-label="Listening">
      <p className="voice-recording-label" role="status">{finishing ? "Transcribing on this device…" : "Listening on this device…"}</p>
      {!finishing && voice.preview && (
        <p className="voice-preview">
          <span className="voice-preview-label">Preview</span>{" "}
          <bdi>{voice.preview}</bdi>
        </p>
      )}
      <label className="voice-attachment">
        <input type="checkbox" disabled={finishing} defaultChecked={voice.includeAudio}
          onChange={event => { voice.includeAudio = event.currentTarget.checked; }} />
        Upload recording with transcript
      </label>
      <div className="voice-controls">
        <button type="button" className="round-button inset" onClick={() => voice.cancel()} aria-label="Cancel"><Icon name="close" size={17} /></button>
        {finishing ? <span className="voice-finishing"><span className="spinner" aria-hidden="true" /></span> : <VoiceWaveform voice={voice} />}
        <button type="button" className="round-button inset" onClick={() => void voice.finish("draft")} disabled={finishing}
          aria-label="Stop" title="Put the words in the message box to read first"><Icon name="stopFill" size={16} /></button>
        <button type="button" className={canSend ? "round-button primary" : "round-button"} onClick={() => void voice.finish("send")}
          disabled={!canSend || finishing} aria-label="Send" title="Send what you said"><Icon name="arrowUp" size={20} /></button>
      </div>
    </div>
  );
}

const WAVEFORM_BARS = 30;

/** The microphone's loudness over the last second and a half, as bars. Only measured levels are drawn. */
function VoiceWaveform({ voice }: { voice: VoicePrompt }) {
  const [levels, setLevels] = useState<number[]>(() => Array(WAVEFORM_BARS).fill(0));
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setInterval(() => setLevels(previous => [...previous.slice(1), voice.audioLevel]), reduce ? 200 : 50);
    return () => window.clearInterval(timer);
  }, [voice]);
  return (
    <span className="voice-waveform" aria-hidden="true">
      {levels.map((level, index) => <span key={index} style={{ height: `${Math.max(3, waveformHeight(level) * 30)}px` }} />)}
    </span>
  );
}

/** Setup is explicit and leaves the draft usable; the microphone opens only once the model is ready. */
function VoiceStatusCard({ voice }: { voice: VoicePrompt }) {
  const state = voice.state;
  let message: string;
  switch (state.kind) {
    case "checking":
    case "loading": message = "Warming up dictation…"; break;
    case "needsDownload": message = `Download on-device dictation (${dictationDownloadMB} MB). Your audio stays in this browser unless you attach it.`; break;
    case "downloading": message = `Downloading dictation… ${state.percent}%`; break;
    case "requestingPermission": message = "Opening the microphone…"; break;
    case "failed": message = state.message; break;
    default: return null;
  }
  const failed = state.kind === "failed";
  return (
    <div className="voice-card">
      <span className={failed ? "voice-card-icon failed" : "voice-card-icon"}><Icon name={failed ? "micSlash" : "mic"} size={18} /></span>
      <span className="voice-card-message" role={failed ? "alert" : "status"}>{message}</span>
      {state.kind === "needsDownload" ? <button className="voice-download" autoFocus onClick={() => void voice.start(true)}>Download</button> : null}
      <button className="plain-icon-button" onClick={() => voice.cancel()} aria-label={failed ? "Dismiss" : "Cancel"}><Icon name="close" size={14} /></button>
    </div>
  );
}
