import { useEffect, useRef, type MutableRefObject } from "react";
import {
  AUTO_REFRESH_MIN_COOLDOWN_MS,
  clearRefreshTimer,
  computeAutoRefreshBackoffMs,
  computeRefreshDelayMs,
  refreshSessionIfNearExpiry,
  scheduleRefreshTimeout,
  scheduleRefreshTimer,
} from "./authSessionRefreshTimer";
import { useResumeEpochEffect } from "./useResumeEpochEffect";

type SessionRef<TSession> = MutableRefObject<TSession | null>;
type TimeoutRef = MutableRefObject<number | null>;

function useLatestRef<TValue>(value: TValue): MutableRefObject<TValue> {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

export type ExpiringSessionLike = {
  expires_at: number;
};

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function startSessionAutoRefreshController<TSession extends ExpiringSessionLike>(params: {
  session: TSession;
  sessionRef: SessionRef<TSession>;
  timeoutRef: TimeoutRef;
  consecutiveShortRefreshesRef: MutableRefObject<number>;
  lastAttemptAtMsRef?: MutableRefObject<number>;
  refreshLocked: () => Promise<unknown>;
}): () => void {
  let cancelled = false;
  const lastAttemptAtMsRef = params.lastAttemptAtMsRef ?? { current: 0 };
  const rawDelayMs = computeRefreshDelayMs({ expiresAtSec: params.session.expires_at });
  if (rawDelayMs >= AUTO_REFRESH_MIN_COOLDOWN_MS) {
    params.consecutiveShortRefreshesRef.current = 0;
    lastAttemptAtMsRef.current = 0;
  }

  const remainingBackoffMs = (): number => {
    if (params.consecutiveShortRefreshesRef.current <= 0) return 0;
    const backoffMs = computeAutoRefreshBackoffMs(params.consecutiveShortRefreshesRef.current);
    if (lastAttemptAtMsRef.current <= 0) return backoffMs;
    return Math.max(0, backoffMs - (Date.now() - lastAttemptAtMsRef.current));
  };

  const attemptRefresh = async () => {
    if (cancelled || isDocumentHidden()) return;
    const current = params.sessionRef.current;
    if (!current) return;
    // If another path (e.g. useSessionResumeRefresh) already rotated the session
    // before React re-rendered, reschedule for the fresher token instead of refreshing again.
    if (computeRefreshDelayMs({ expiresAtSec: current.expires_at }) > 0) {
      scheduleIfVisible();
      return;
    }
    params.consecutiveShortRefreshesRef.current += 1;
    lastAttemptAtMsRef.current = Date.now();
    try {
      await params.refreshLocked();
    } catch {
      // Transient failure: fall through and reschedule with backoff.
    }
    if (cancelled || isDocumentHidden()) return;

    // Whether the refresh returned the identical session (skipped state update)
    // or hit a transient error leaving the same session in place, reschedule with
    // exponential backoff so auto-refresh neither spins nor dies permanently.
    if (params.sessionRef.current === current) {
      scheduleRefreshTimeout({
        timeoutRef: params.timeoutRef,
        delayMs: computeAutoRefreshBackoffMs(params.consecutiveShortRefreshesRef.current),
        triggerRefresh: () => {
          void attemptRefresh();
        },
      });
    }
  };

  const scheduleIfVisible = () => {
    if (cancelled) return;
    if (isDocumentHidden()) {
      clearRefreshTimer(params.timeoutRef);
      return;
    }
    const current = params.sessionRef.current ?? params.session;
    if (!current) return;
    scheduleRefreshTimer({
      timeoutRef: params.timeoutRef,
      expiresAtSec: current.expires_at,
      minDelayMs: remainingBackoffMs(),
      triggerRefresh: () => {
        void attemptRefresh();
      },
    });
  };

  scheduleIfVisible();

  const handleVisibilityChange = () => {
    scheduleIfVisible();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  return () => {
    cancelled = true;
    clearRefreshTimer(params.timeoutRef);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}

function useSessionRefSync<TSession>(params: {
  session: TSession | null;
  sessionRef: SessionRef<TSession>;
}) {
  useEffect(() => {
    params.sessionRef.current = params.session;
  }, [params.session, params.sessionRef]);
}

function useSessionAutoRefresh<TSession extends ExpiringSessionLike>(params: {
  session: TSession | null;
  sessionRef: SessionRef<TSession>;
  timeoutRef: TimeoutRef;
  refreshLocked: () => Promise<unknown>;
}) {
  const refreshLockedRef = useLatestRef(params.refreshLocked);
  const consecutiveShortRefreshesRef = useRef(0);
  const lastAttemptAtMsRef = useRef(0);

  useEffect(() => {
    clearRefreshTimer(params.timeoutRef);
    if (!params.session) {
      consecutiveShortRefreshesRef.current = 0;
      lastAttemptAtMsRef.current = 0;
      return;
    }

    return startSessionAutoRefreshController({
      session: params.session,
      sessionRef: params.sessionRef,
      timeoutRef: params.timeoutRef,
      consecutiveShortRefreshesRef,
      lastAttemptAtMsRef,
      refreshLocked: () => refreshLockedRef.current(),
    });
  }, [
    params.session,
    params.sessionRef,
    params.timeoutRef,
  ]);
}

function useSessionResumeRefresh<TSession extends ExpiringSessionLike>(params: {
  resumeEpoch: number;
  sessionRef: SessionRef<TSession>;
  refreshLocked: () => Promise<unknown>;
  onResumeWithSession: (session: TSession) => void;
  thresholdSec?: number;
}) {
  const refreshLockedRef = useLatestRef(params.refreshLocked);
  const onResumeWithSessionRef = useLatestRef(params.onResumeWithSession);

  useResumeEpochEffect(params.resumeEpoch, () => {
    const current = params.sessionRef.current;
    if (!current) return;
    void (async () => {
      try {
        await refreshSessionIfNearExpiry({
          session: current,
          refreshLocked: () => refreshLockedRef.current(),
          thresholdSec: params.thresholdSec ?? 60,
        });
      } catch {
        // The canonical resume callback performs the final usable-session check.
      }
      const usableCandidate = params.sessionRef.current;
      if (!usableCandidate) return;
      onResumeWithSessionRef.current(usableCandidate);
    })();
  });
}

export function useAuthSessionLifecycle<TSession extends ExpiringSessionLike>(params: {
  resumeEpoch: number;
  session: TSession | null;
  sessionRef: SessionRef<TSession>;
  refreshTimeoutRef: TimeoutRef;
  refreshLocked: () => Promise<unknown>;
  onSessionAvailable: (session: TSession) => void;
  onResumeWithSession: (session: TSession) => void;
  onSessionMissing?: () => void;
  didJustSignInRef?: MutableRefObject<boolean>;
  onDidJustSignIn?: () => void;
  resumeThresholdSec?: number;
}) {
  const onSessionAvailableRef = useLatestRef(params.onSessionAvailable);
  const onSessionMissingRef = useLatestRef(params.onSessionMissing);
  const onDidJustSignInRef = useLatestRef(params.onDidJustSignIn);

  useSessionRefSync({
    session: params.session,
    sessionRef: params.sessionRef,
  });

  useSessionAutoRefresh({
    session: params.session,
    sessionRef: params.sessionRef,
    timeoutRef: params.refreshTimeoutRef,
    refreshLocked: params.refreshLocked,
  });

  useSessionResumeRefresh({
    resumeEpoch: params.resumeEpoch,
    sessionRef: params.sessionRef,
    refreshLocked: params.refreshLocked,
    onResumeWithSession: params.onResumeWithSession,
    thresholdSec: params.resumeThresholdSec ?? 60,
  });

  useEffect(() => {
    if (!params.session) {
      onSessionMissingRef.current?.();
      return;
    }
    onSessionAvailableRef.current(params.session);
  }, [params.session]);

  useEffect(() => {
    if (!params.session) return;
    if (!params.didJustSignInRef || !params.onDidJustSignIn) return;
    if (!params.didJustSignInRef.current) return;
    params.didJustSignInRef.current = false;
    onDidJustSignInRef.current?.();
  }, [params.session, params.didJustSignInRef, params.onDidJustSignIn]);
}
