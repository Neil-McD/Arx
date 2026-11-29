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

function useSessionRefSync<TSession>(params: {
  session: TSession | null;
  sessionRef: SessionRef<TSession>;
  onSessionCleared?: () => void;
}) {
  const onSessionClearedRef = useLatestRef(params.onSessionCleared);

  useEffect(() => {
    params.sessionRef.current = params.session;
    if (!params.session) {
      onSessionClearedRef.current?.();
    }
  }, [params.session, params.sessionRef]);
}

function useSessionAutoRefresh<TSession extends ExpiringSessionLike>(params: {
  session: TSession | null;
  sessionRef: SessionRef<TSession>;
  timeoutRef: TimeoutRef;
  refreshLocked: () => Promise<unknown>;
  retryDelayMs?: number;
  retryIfNotExpired?: boolean;
}) {
  const refreshLockedRef = useLatestRef(params.refreshLocked);
  const consecutiveShortRefreshesRef = useRef(0);

  useEffect(() => {
    clearRefreshTimer(params.timeoutRef);
    if (!params.session) {
      consecutiveShortRefreshesRef.current = 0;
      return;
    }

    let cancelled = false;
    const rawDelayMs = computeRefreshDelayMs({ expiresAtSec: params.session.expires_at });
    if (rawDelayMs >= AUTO_REFRESH_MIN_COOLDOWN_MS) {
      consecutiveShortRefreshesRef.current = 0;
    }
    const minDelayMs =
      consecutiveShortRefreshesRef.current > 0
        ? computeAutoRefreshBackoffMs(consecutiveShortRefreshesRef.current)
        : 0;

    const attemptRefresh = async () => {
      if (cancelled) return;
      const current = params.sessionRef.current;
      if (!current) return;
      consecutiveShortRefreshesRef.current += 1;
      const refreshed = await refreshLockedRef.current();
      if (cancelled) return;

      if (refreshed) {
        // If adoptAuthSession skipped setAuthSession (identical session returned),
        // reschedule with backoff instead of either spinning or going silent.
        if (params.sessionRef.current === current) {
          scheduleRefreshTimeout({
            timeoutRef: params.timeoutRef,
            delayMs: computeAutoRefreshBackoffMs(consecutiveShortRefreshesRef.current),
            triggerRefresh: () => {
              void attemptRefresh();
            },
          });
        }
        return;
      }

      if (!params.retryIfNotExpired || !params.retryDelayMs) return;
      const now = Math.floor(Date.now() / 1000);
      if (current.expires_at > now) {
        scheduleRefreshTimeout({
          timeoutRef: params.timeoutRef,
          delayMs: Math.max(params.retryDelayMs, computeAutoRefreshBackoffMs(consecutiveShortRefreshesRef.current)),
          triggerRefresh: () => {
            void attemptRefresh();
          },
        });
      }
    };

    scheduleRefreshTimer({
      timeoutRef: params.timeoutRef,
      expiresAtSec: params.session.expires_at,
      minDelayMs,
      triggerRefresh: () => {
        void attemptRefresh();
      },
    });

    return () => {
      cancelled = true;
      clearRefreshTimer(params.timeoutRef);
    };
  }, [
    params.session,
    params.sessionRef,
    params.timeoutRef,
    params.retryDelayMs,
    params.retryIfNotExpired,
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
  onMount: () => void | Promise<void>;
  onSessionAvailable: (session: TSession) => void;
  onResumeWithSession: (session: TSession) => void;
  onSessionMissing?: () => void;
  onSessionCleared?: () => void;
  didJustSignInRef?: MutableRefObject<boolean>;
  onDidJustSignIn?: () => void;
  autoRefreshRetryDelayMs?: number;
  autoRefreshRetryIfNotExpired?: boolean;
  resumeThresholdSec?: number;
}) {
  const onMountRef = useLatestRef(params.onMount);
  const onSessionAvailableRef = useLatestRef(params.onSessionAvailable);
  const onSessionMissingRef = useLatestRef(params.onSessionMissing);
  const onDidJustSignInRef = useLatestRef(params.onDidJustSignIn);

  useEffect(() => {
    void onMountRef.current();
  }, []);

  useSessionRefSync({
    session: params.session,
    sessionRef: params.sessionRef,
    onSessionCleared: params.onSessionCleared,
  });

  useSessionAutoRefresh({
    session: params.session,
    sessionRef: params.sessionRef,
    timeoutRef: params.refreshTimeoutRef,
    refreshLocked: params.refreshLocked,
    retryDelayMs: params.autoRefreshRetryDelayMs,
    retryIfNotExpired: params.autoRefreshRetryIfNotExpired,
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
