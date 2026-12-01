import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

export const DEFAULT_NEAR_BOTTOM_THRESHOLD_PX = 96;
export const DEFAULT_NEAR_TOP_THRESHOLD_PX = 160;

export type ScrollAnchorSnapshot = {
  scrollHeight: number;
  scrollTop: number;
};

export function computeDistanceFromBottom(metrics: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export function isWithinNearBottom(
  metrics: { scrollHeight: number; scrollTop: number; clientHeight: number },
  thresholdPx: number = DEFAULT_NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  return computeDistanceFromBottom(metrics) <= thresholdPx;
}

export function computePrependedScrollTop(
  anchor: ScrollAnchorSnapshot,
  nextScrollHeight: number,
): number {
  return Math.max(0, nextScrollHeight - anchor.scrollHeight + anchor.scrollTop);
}

export type UseStickyBottomScrollOptions = {
  /** Primary scrollable container. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Optional explicit inner content wrapper to observe for height changes. Falls back to `scrollRef.current.firstElementChild`. */
  contentRef?: RefObject<HTMLElement | null>;
  /** Optional composer container whose height changes should keep the latest message visible while pinned. */
  composerRef?: RefObject<HTMLElement | null>;
  /** Changes whenever the user switches channel, thread, DM conversation, or Guide episode. */
  scopeKey: string | null;
  /** Changes when new content arrives at the tail (message id, streaming text length, etc.). */
  tailKey: string | number;
  /** When false, disables bottom-pinning (e.g. Home at rest). Default true. */
  enabled?: boolean;
  /** When `enabled` becomes false, snaps `scrollTop = 0`. Default false. */
  topWhenDisabled?: boolean;
  /** True when the latest `tailKey` change is the viewer's own newly sent message (forces re-pin). */
  ownTail?: boolean;
  /** True while older history is being prepended (suspends bottom snap). */
  isPrepending?: boolean;
  /** When false, tail updates while unpinned still stay unpinned but do NOT pop `showJumpToLatest` (e.g. silent activity). Default true. */
  notifyJumpOnTailUpdate?: boolean;
  /** Distance from bottom (px) still considered pinned. Default 96. */
  nearBottomThresholdPx?: number;
  /** Distance from top (px) that fires `onNearTop`. Default 160. */
  nearTopThresholdPx?: number;
  /** Called right before programmatic scroll adjustments (e.g. to lock mobile reading mode). */
  onBeforeProgrammaticScroll?: (mode: "instant" | "smooth") => void;
  /** Called when pinned state flips between true and false. */
  onPinnedChange?: (pinned: boolean) => void;
  /** Called when the user reaches or snaps to the bottom. */
  onReachBottom?: () => void;
  /** Called when the user scrolls near the top of the viewport. */
  onNearTop?: () => void;
};

export function useStickyBottomScroll(options: UseStickyBottomScrollOptions) {
  const {
    scrollRef,
    contentRef,
    composerRef,
    scopeKey,
    tailKey,
    enabled = true,
    topWhenDisabled = false,
    ownTail = false,
    isPrepending = false,
    notifyJumpOnTailUpdate = true,
    nearBottomThresholdPx = DEFAULT_NEAR_BOTTOM_THRESHOLD_PX,
    nearTopThresholdPx = DEFAULT_NEAR_TOP_THRESHOLD_PX,
  } = options;

  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const isPinnedRef = useRef(true);
  const programmaticUntilRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const previousScopeKeyRef = useRef<string | null>(null);
  const previousEnabledRef = useRef<boolean>(enabled);
  const previousTailKeyRef = useRef<string | number>(tailKey);
  const attachedScrollElRef = useRef<HTMLElement | null>(null);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const isPrependingRef = useRef(isPrepending);
  isPrependingRef.current = isPrepending;
  const thresholdRef = useRef(nearBottomThresholdPx);
  thresholdRef.current = nearBottomThresholdPx;
  const topThresholdRef = useRef(nearTopThresholdPx);
  topThresholdRef.current = nearTopThresholdPx;
  const onBeforeProgrammaticScrollRef = useRef(options.onBeforeProgrammaticScroll);
  onBeforeProgrammaticScrollRef.current = options.onBeforeProgrammaticScroll;
  const onPinnedChangeRef = useRef(options.onPinnedChange);
  onPinnedChangeRef.current = options.onPinnedChange;
  const onReachBottomRef = useRef(options.onReachBottom);
  onReachBottomRef.current = options.onReachBottom;
  const onNearTopRef = useRef(options.onNearTop);
  onNearTopRef.current = options.onNearTop;

  const setPinned = useCallback((next: boolean) => {
    if (isPinnedRef.current === next) return;
    isPinnedRef.current = next;
    onPinnedChangeRef.current?.(next);
  }, []);

  const snapToBottom = useCallback(
    (behavior: "instant" | "smooth" = "instant", notifyCaughtUp = false) => {
      const el = scrollRef.current;
      if (!el) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      programmaticUntilRef.current = now + (behavior === "smooth" ? 450 : 120);
      onBeforeProgrammaticScrollRef.current?.(behavior);
      setPinned(true);
      setShowJumpToLatest(false);
      if (behavior === "smooth" && typeof el.scrollTo === "function") {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else {
        el.scrollTop = el.scrollHeight;
      }
      if (notifyCaughtUp) {
        onReachBottomRef.current?.();
      }
    },
    [scrollRef, setPinned],
  );

  const jumpToLatest = useCallback(
    (behavior: "instant" | "smooth" = "smooth") => {
      snapToBottom(behavior, true);
    },
    [snapToBottom],
  );

  const captureScrollAnchor = useCallback((): ScrollAnchorSnapshot | null => {
    const el = scrollRef.current;
    if (!el) return null;
    const snapshot: ScrollAnchorSnapshot = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
    pendingAnchorRef.current = snapshot;
    return snapshot;
  }, [scrollRef]);

  const restoreScrollAnchor = useCallback(() => {
    const el = scrollRef.current;
    const anchor = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    if (!el || !anchor) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    programmaticUntilRef.current = now + 120;
    onBeforeProgrammaticScrollRef.current?.("instant");
    el.scrollTop = computePrependedScrollTop(anchor, el.scrollHeight);
  }, [scrollRef]);

  // Scope changes & enable/disable transitions: instant snap (never smooth crawl on open).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const scopeChanged = previousScopeKeyRef.current !== scopeKey;
    const enabledChanged = previousEnabledRef.current !== enabled;
    const elChanged = attachedScrollElRef.current !== el;
    if (scopeChanged) {
      pendingAnchorRef.current = null;
    }
    previousScopeKeyRef.current = scopeKey;
    previousEnabledRef.current = enabled;
    attachedScrollElRef.current = el;

    if (!el) return;
    if (!enabled) {
      if (topWhenDisabled && (enabledChanged || scopeChanged || elChanged)) {
        el.scrollTop = 0;
        setShowJumpToLatest(false);
      }
      return;
    }
    if (scopeChanged || enabledChanged || elChanged) {
      previousTailKeyRef.current = tailKey;
      snapToBottom("instant", true);
      const frame =
        typeof window !== "undefined"
          ? window.requestAnimationFrame(() => {
              if (enabledRef.current && isPinnedRef.current && !isPrependingRef.current) {
                const current = scrollRef.current;
                if (current) {
                  programmaticUntilRef.current =
                    (typeof performance !== "undefined" ? performance.now() : Date.now()) + 120;
                  current.scrollTop = current.scrollHeight;
                }
              }
            })
          : null;
      return () => {
        if (frame !== null && typeof window !== "undefined") window.cancelAnimationFrame(frame);
      };
    }
  }, [enabled, scopeKey, scrollRef, snapToBottom, tailKey, topWhenDisabled]);

  // Tail updates (new messages or streaming tokens): follow if pinned or own message; else show pill.
  useLayoutEffect(() => {
    if (previousTailKeyRef.current === tailKey) return;
    previousTailKeyRef.current = tailKey;
    if (!enabled || isPrepending) return;
    if (ownTail || isPinnedRef.current) {
      snapToBottom("instant", true);
    } else if (notifyJumpOnTailUpdate) {
      setShowJumpToLatest(true);
    }
  }, [enabled, isPrepending, notifyJumpOnTailUpdate, ownTail, snapToBottom, tailKey]);

  // User scroll & instant upward-intent listeners (unpin immediately on wheel/touch/keyboard up).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      if (!enabledRef.current) return;
      if (event.deltaY < 0) {
        programmaticUntilRef.current = 0;
        setPinned(false);
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      touchStartYRef.current = event.touches[0]?.clientY ?? null;
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (!enabledRef.current) return;
      const startY = touchStartYRef.current;
      const currentY = event.touches[0]?.clientY ?? null;
      if (startY !== null && currentY !== null && currentY - startY > 8) {
        // Dragging finger downward scrolls viewport UP toward older messages.
        programmaticUntilRef.current = 0;
        setPinned(false);
      }
    };

    const handleTouchEnd = () => {
      touchStartYRef.current = null;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!enabledRef.current) return;
      if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") {
        programmaticUntilRef.current = 0;
        setPinned(false);
      }
    };

    const handleScroll = () => {
      if (!enabledRef.current) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const nearBottom = isWithinNearBottom(el, thresholdRef.current);
      if (nearBottom) {
        setPinned(true);
        setShowJumpToLatest(false);
        onReachBottomRef.current?.();
      } else if (now >= programmaticUntilRef.current) {
        setPinned(false);
      }
      if (el.scrollTop <= topThresholdRef.current && !isPrependingRef.current) {
        onNearTopRef.current?.();
      }
    };

    el.addEventListener("wheel", handleWheel, { passive: true });
    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: true });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("keydown", handleKeyDown);
    el.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("keydown", handleKeyDown);
      el.removeEventListener("scroll", handleScroll);
    };
  }, [enabled, scopeKey, scrollRef, setPinned]);

  // Inner content, viewport, and composer ResizeObserver: keeps bottom pinned across
  // image decodes, protected blob loads, font paints, streaming reflows, and composer growth.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const keepPinnedOnResize = () => {
      if (!enabledRef.current || !isPinnedRef.current || isPrependingRef.current) return;
      const current = scrollRef.current;
      if (!current) return;
      if (computeDistanceFromBottom(current) <= 1) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      programmaticUntilRef.current = now + 120;
      onBeforeProgrammaticScrollRef.current?.("instant");
      current.scrollTop = current.scrollHeight;
    };

    const resizeObserver = new ResizeObserver(keepPinnedOnResize);
    resizeObserver.observe(el);

    const composerEl = composerRef?.current ?? null;
    if (composerEl) resizeObserver.observe(composerEl);

    const observedChildren = new Set<Element>();
    const syncObservedChildren = () => {
      const explicitContent = contentRef?.current ?? null;
      const nextTargets = explicitContent ? [explicitContent] : Array.from(el.children);
      const nextSet = new Set<Element>(nextTargets);
      for (const existing of observedChildren) {
        if (!nextSet.has(existing)) {
          resizeObserver.unobserve(existing);
          observedChildren.delete(existing);
        }
      }
      for (const target of nextSet) {
        if (!observedChildren.has(target)) {
          resizeObserver.observe(target);
          observedChildren.add(target);
        }
      }
    };
    syncObservedChildren();

    // If children mount/swap (e.g., skeleton -> feed, sibling DM messages, thread reply list),
    // keep all direct children observed without recreating the ResizeObserver.
    let mutationObserver: MutationObserver | null = null;
    if (!contentRef && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        syncObservedChildren();
        keepPinnedOnResize();
      });
      mutationObserver.observe(el, { childList: true });
    }

    return () => {
      mutationObserver?.disconnect();
      resizeObserver.disconnect();
    };
  }, [composerRef, contentRef, enabled, scopeKey, scrollRef]);

  return useMemo(
    () => ({
      isPinnedRef,
      showJumpToLatest,
      setShowJumpToLatest,
      jumpToLatest,
      snapToBottom,
      captureScrollAnchor,
      restoreScrollAnchor,
    }),
    [captureScrollAnchor, jumpToLatest, restoreScrollAnchor, showJumpToLatest, snapToBottom],
  );
}
