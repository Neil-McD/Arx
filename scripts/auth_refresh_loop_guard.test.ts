import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AUTO_REFRESH_MAX_BACKOFF_MS,
  AUTO_REFRESH_MIN_COOLDOWN_MS,
  computeAutoRefreshBackoffMs,
  computeRefreshDelayMs,
} from "../shared/authSessionRefreshTimer";
import {
  refreshAuthSessionResult,
  refreshAuthSessionWithLockResult,
  type AuthSessionRefreshResultInFlightRef,
} from "../shared/authCore";
import {
  bootstrapConvexAuthenticatedClient,
  clearAuthenticatedBootstrapCache,
} from "../shared/convexAuthenticatedClient";
import { startSessionAutoRefreshController } from "../shared/useAuthSessionLifecycle";
import { ConvexHttpClient } from "convex/browser";

afterEach(() => {
  clearAuthenticatedBootstrapCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("auth refresh spin-loop protections", () => {
  test("auto-refresh backoff enforces 30s -> 60s -> 120s -> 240s cap and prevents 0ms loops", () => {
    expect(computeAutoRefreshBackoffMs(1)).toBe(AUTO_REFRESH_MIN_COOLDOWN_MS);
    expect(computeAutoRefreshBackoffMs(2)).toBe(60_000);
    expect(computeAutoRefreshBackoffMs(3)).toBe(120_000);
    expect(computeAutoRefreshBackoffMs(4)).toBe(AUTO_REFRESH_MAX_BACKOFF_MS);
    expect(computeAutoRefreshBackoffMs(99)).toBe(AUTO_REFRESH_MAX_BACKOFF_MS);

    // Even if expiresAtSec is already in the past, minDelayMs enforces the cooldown floor.
    const nowSec = 1_800_000_000;
    expect(
      computeRefreshDelayMs({
        expiresAtSec: nowSec - 600,
        nowSec,
        minDelayMs: computeAutoRefreshBackoffMs(1),
      }),
    ).toBe(AUTO_REFRESH_MIN_COOLDOWN_MS);
  });

  test("server-relative expires_in defeats a 10-minute-fast client clock", async () => {
    const serverNowSec = Math.floor(Date.now() / 1000) - 600; // client clock is 10m ahead of server
    const serverExpiresAt = serverNowSec + 300; // 5-minute token on server clock (would look 5m expired on client clock!)

    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            access_token: "fresh-token",
            expires_at: serverExpiresAt,
            expires_in: 300,
            user: { id: "user_clock_skew" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("window", {
      location: { origin: "https://www.polynet.ai" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal("fetch", fetchMock);

    const routine = await refreshAuthSessionResult();
    expect(routine.status).toBe("refreshed");
    if (routine.status !== "refreshed") throw new Error("expected refreshed");

    // Client computes refresh delay ~210s out instead of 0ms!
    const delayMs = computeRefreshDelayMs({ expiresAtSec: routine.session.expires_at });
    expect(delayMs).toBeGreaterThanOrEqual(200_000);
    expect(delayMs).toBeLessThanOrEqual(220_000);

    // Routine refresh sends empty payload (no force_refresh); forced refresh sets force_refresh: true.
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"))).toEqual({});
    await refreshAuthSessionResult({ forceRefresh: true });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body ?? "{}"))).toEqual({
      force_refresh: true,
    });
  });

  test("routine token rotation reuses cached bootstrapActor instead of re-mutating on every refresh", async () => {
    vi.stubEnv("VITE_CONVEX_URL", "https://example-deployment.convex.cloud");
    const setAuthSpy = vi.spyOn(ConvexHttpClient.prototype, "setAuth").mockImplementation(() => {});
    const mutationSpy = vi
      .spyOn(ConvexHttpClient.prototype, "mutation")
      .mockResolvedValue({
        authSubject: "user_rotate_1",
        dbUserId: "db_user_1",
      } as any);

    const first = await bootstrapConvexAuthenticatedClient({
      access_token: "token_v1",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      user: { id: "user_rotate_1" },
    });
    const second = await bootstrapConvexAuthenticatedClient({
      access_token: "token_v2",
      expires_at: Math.floor(Date.now() / 1000) + 600,
      user: { id: "user_rotate_1" },
    });

    expect(mutationSpy).toHaveBeenCalledTimes(1);
    expect(first.authSubject).toBe("user_rotate_1");
    expect(second.authSubject).toBe("user_rotate_1");
    expect(setAuthSpy).toHaveBeenCalledWith("token_v1");
    expect(setAuthSpy).toHaveBeenCalledWith("token_v2");
  });

  test("clearAuthenticatedBootstrapCache during a pending rotated-token lookup never resurrects signed-out cache", async () => {
    vi.stubEnv("VITE_CONVEX_URL", "https://example-deployment.convex.cloud");
    vi.spyOn(ConvexHttpClient.prototype, "setAuth").mockImplementation(() => {});

    let resolveFirst!: (value: any) => void;
    let callCount = 0;
    const mutationSpy = vi.spyOn(ConvexHttpClient.prototype, "mutation").mockImplementation(
      () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({ authSubject: "user_race_1", dbUserId: "db_user_fresh" } as any);
      },
    );

    const p1 = bootstrapConvexAuthenticatedClient({
      access_token: "tok_a",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      user: { id: "user_race_1" },
    });
    const p2 = bootstrapConvexAuthenticatedClient({
      access_token: "tok_b",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      user: { id: "user_race_1" },
    });

    // Sign-out clears the cache while p1/p2 are still in flight.
    clearAuthenticatedBootstrapCache();
    resolveFirst({ authSubject: "user_race_1", dbUserId: "db_user_old" });
    await Promise.all([p1, p2]);

    // Re-signing in MUST re-run auth:bootstrapActor instead of reading a resurrected stale entry.
    const afterSignIn = await bootstrapConvexAuthenticatedClient({
      access_token: "tok_c",
      expires_at: Math.floor(Date.now() / 1000) + 300,
      user: { id: "user_race_1" },
    });
    expect(mutationSpy).toHaveBeenCalledTimes(2);
    expect(afterSignIn.bootstrap?.dbUserId).toBe("db_user_fresh");
  });

  test("forced 401 refresh does not settle for an in-flight non-forced refresh returning the same rejected token", async () => {
    const inFlightRef: AuthSessionRefreshResultInFlightRef = { current: null };
    let resolveNonForced!: (value: any) => void;
    const nonForced = refreshAuthSessionWithLockResult({
      inFlightRef,
      lockKey: 1,
      forceRefresh: false,
      baselineAccessToken: "rejected-tok",
      isLockKeyCurrent: (k) => k === 1,
      refreshSession: () => new Promise((resolve) => { resolveNonForced = resolve; }),
      onRefreshed: () => {},
    });

    const forcedRefreshSpy = vi.fn(async () => ({
      status: "refreshed" as const,
      session: {
        access_token: "fresh-forced-tok",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        user: { id: "user_1" },
      },
    }));

    const forced = refreshAuthSessionWithLockResult({
      inFlightRef,
      lockKey: 1,
      forceRefresh: true,
      baselineAccessToken: "rejected-tok",
      isLockKeyCurrent: (k) => k === 1,
      refreshSession: forcedRefreshSpy,
      onRefreshed: () => {},
    });

    resolveNonForced({
      status: "refreshed",
      session: {
        access_token: "rejected-tok",
        expires_at: Math.floor(Date.now() / 1000) + 300,
        user: { id: "user_1" },
      },
    });

    const [nonForcedRes, forcedRes] = await Promise.all([nonForced, forced]);
    expect(nonForcedRes.status).toBe("refreshed");
    expect(forcedRefreshSpy).toHaveBeenCalledTimes(1);
    expect(forcedRes.status === "refreshed" ? forcedRes.session.access_token : null).toBe(
      "fresh-forced-tok",
    );
  });

  test("hidden background tabs do not run proactive refresh timers and resume cleanly on visibilitychange", async () => {
    vi.useFakeTimers();
    const nowMs = 1_800_000_000_000;
    vi.setSystemTime(nowMs);

    const listeners = new Set<() => void>();
    const fakeDocument = {
      visibilityState: "hidden" as "hidden" | "visible",
      addEventListener: (_event: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        listeners.delete(listener);
      },
    };
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const session = {
      access_token: "tok-1",
      expires_at: Math.floor(nowMs / 1000) + 120,
      user: { id: "user_hidden_tab" },
    };
    const sessionRef = { current: session };
    const timeoutRef = { current: null as number | null };
    const consecutiveShortRefreshesRef = { current: 0 };
    const refreshLocked = vi.fn(async () => session);

    const cleanup = startSessionAutoRefreshController({
      session,
      sessionRef,
      timeoutRef,
      consecutiveShortRefreshesRef,
      refreshLocked,
    });

    // Advance 60 minutes while tab is hidden: zero background refreshes!
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(refreshLocked).not.toHaveBeenCalled();

    // User returns to the tab: immediately schedules refresh, then backs off on identical short token.
    fakeDocument.visibilityState = "visible";
    for (const listener of listeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshLocked).toHaveBeenCalledTimes(1);

    // Next 29s should stay quiet (30s backoff floor), then fire once at 30s.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(refreshLocked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshLocked).toHaveBeenCalledTimes(2);

    // Tab goes hidden again: cancels pending backoff timer immediately.
    fakeDocument.visibilityState = "hidden";
    for (const listener of listeners) listener();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshLocked).toHaveBeenCalledTimes(2);

    // Waking after being hidden longer than backoff (10m > 60s) refreshes immediately (0ms),
    // and a transient failure (returning null or throwing) still reschedules with backoff!
    refreshLocked.mockResolvedValueOnce(null as any);
    fakeDocument.visibilityState = "visible";
    for (const listener of listeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshLocked).toHaveBeenCalledTimes(3);

    // Backoff after 3 consecutive short/failed refreshes is 120s — fires again at 120s instead of dying!
    refreshLocked.mockRejectedValueOnce(new Error("transient 503"));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(refreshLocked).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshLocked).toHaveBeenCalledTimes(4);

    // Even after a thrown rejection, auto-refresh recovers and retries after max backoff (240s).
    await vi.advanceTimersByTimeAsync(240_000);
    expect(refreshLocked).toHaveBeenCalledTimes(5);

    cleanup();
  });
});
