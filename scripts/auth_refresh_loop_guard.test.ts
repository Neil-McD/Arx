import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AUTO_REFRESH_MAX_BACKOFF_MS,
  AUTO_REFRESH_MIN_COOLDOWN_MS,
  computeAutoRefreshBackoffMs,
  computeRefreshDelayMs,
} from "../shared/authSessionRefreshTimer";
import { refreshAuthSessionResult } from "../shared/authCore";
import {
  bootstrapConvexAuthenticatedClient,
  clearAuthenticatedBootstrapCache,
} from "../shared/convexAuthenticatedClient";
import { ConvexHttpClient } from "convex/browser";

afterEach(() => {
  clearAuthenticatedBootstrapCache();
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
});
