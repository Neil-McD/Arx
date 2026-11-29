type TimeoutRef = { current: number | null };
type ExpiringSessionLike = {
  expires_at: number;
};

export const AUTO_REFRESH_MIN_COOLDOWN_MS = 30_000;
export const AUTO_REFRESH_MAX_BACKOFF_MS = 240_000;

export function computeAutoRefreshBackoffMs(consecutiveShortRefreshes: number): number {
  const step = Math.max(0, Math.min(Math.floor(consecutiveShortRefreshes) - 1, 3));
  return Math.min(AUTO_REFRESH_MIN_COOLDOWN_MS * 2 ** step, AUTO_REFRESH_MAX_BACKOFF_MS);
}

export function computeRefreshDelayMs(params: {
  expiresAtSec: number;
  nowSec?: number;
  leadSec?: number;
  minSec?: number;
  minDelayMs?: number;
}): number {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const leadSec = params.leadSec ?? 90;
  const minSec = params.minSec ?? 5;
  const minDelayMs = Math.max(0, params.minDelayMs ?? 0);
  if (params.expiresAtSec <= nowSec + leadSec) {
    return minDelayMs;
  }
  const refreshAtSec = Math.max(params.expiresAtSec - leadSec, nowSec + minSec);
  return Math.max((refreshAtSec - nowSec) * 1000, minDelayMs);
}

export function clearRefreshTimer(timeoutRef: TimeoutRef): void {
  if (timeoutRef.current) {
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }
}

export function scheduleRefreshTimeout(params: {
  timeoutRef: TimeoutRef;
  delayMs: number;
  triggerRefresh: () => void;
}): void {
  clearRefreshTimer(params.timeoutRef);
  params.timeoutRef.current = window.setTimeout(() => {
    params.triggerRefresh();
  }, Math.max(0, params.delayMs));
}

export function scheduleRefreshTimer(params: {
  timeoutRef: TimeoutRef;
  expiresAtSec: number;
  minDelayMs?: number;
  triggerRefresh: () => void;
}): number {
  const delayMs = computeRefreshDelayMs({
    expiresAtSec: params.expiresAtSec,
    minDelayMs: params.minDelayMs,
  });
  scheduleRefreshTimeout({
    timeoutRef: params.timeoutRef,
    delayMs,
    triggerRefresh: params.triggerRefresh,
  });
  return delayMs;
}

export async function refreshSessionIfNearExpiry(params: {
  session: ExpiringSessionLike | null | undefined;
  refreshLocked: () => Promise<unknown>;
  nowSec?: number;
  thresholdSec?: number;
}): Promise<boolean> {
  const session = params.session ?? null;
  if (!session) return false;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const thresholdSec = params.thresholdSec ?? 60;
  if (session.expires_at > nowSec + thresholdSec) return false;
  await params.refreshLocked();
  return true;
}
