import { beforeEach, describe, expect, test, vi } from "vitest";

// Minimal deterministic React hook runner that evaluates real useEffect
// dependency arrays across re-renders (proving token rotation stability
// without needing a full browser DOM).
type HookSlot = {
  kind: "state" | "ref" | "effect" | "callback";
  value?: unknown;
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
};

const hookState = vi.hoisted(() => ({
  slots: [] as HookSlot[],
  cursor: 0,
  pendingEffects: [] as Array<{ slotIndex: number; effect: () => (() => void) | void }>,
  reset() {
    for (const slot of this.slots) {
      if (slot.kind === "effect" && typeof slot.cleanup === "function") {
        slot.cleanup();
      }
    }
    this.slots = [];
    this.cursor = 0;
    this.pendingEffects = [];
  },
  beginRender() {
    this.cursor = 0;
    this.pendingEffects = [];
  },
  flushEffects() {
    const queue = this.pendingEffects.splice(0);
    for (const item of queue) {
      const slot = this.slots[item.slotIndex];
      if (typeof slot.cleanup === "function") {
        slot.cleanup();
      }
      slot.cleanup = item.effect();
    }
  },
}));

const reactMockFactory = vi.hoisted(() => {
  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  return () => ({
    Fragment: Symbol.for("react.fragment"),
    createElement: (...args: unknown[]) => args,
    createContext: <T,>(defaultValue: T) => ({ _defaultValue: defaultValue }),
    useContext: <T,>(ctx: { _defaultValue: T }) => ctx._defaultValue,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = hookState.cursor++;
      if (!hookState.slots[idx]) {
        hookState.slots[idx] = {
          kind: "state",
          value: typeof initial === "function" ? (initial as () => T)() : initial,
        };
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const slot = hookState.slots[idx];
        slot.value = typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
      };
      return [hookState.slots[idx].value as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = hookState.cursor++;
      if (!hookState.slots[idx]) {
        hookState.slots[idx] = { kind: "ref", value: { current: initial } };
      }
      return hookState.slots[idx].value as { current: T };
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { kind: "effect", deps, cleanup: prev?.cleanup };
        hookState.pendingEffects.push({ slotIndex: idx, effect });
      }
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { kind: "callback", value: fn, deps };
      }
      return hookState.slots[idx].value as T;
    },
  });
});

vi.mock("react", () => reactMockFactory());
vi.mock("../apps/web/node_modules/react/index.js", () => reactMockFactory());

const loadEmailPrefsMock = vi.hoisted(() => vi.fn());
const updatePreferenceMock = vi.hoisted(() => vi.fn());
vi.mock("../shared/cloudEmailPreferencesGateway", () => ({
  loadCloudEmailPreferences: loadEmailPrefsMock,
  updateCloudEmailPreference: updatePreferenceMock,
}));

const getGlobalGuideSettingsMock = vi.hoisted(() => vi.fn());
const saveGlobalGuideSettingsMock = vi.hoisted(() => vi.fn());
vi.mock("../shared/cloudUserGuideSettingsGateway", () => ({
  getCloudMyGlobalGuideSettings: getGlobalGuideSettingsMock,
  saveCloudMyGlobalGuideSettings: saveGlobalGuideSettingsMock,
}));

import { WebPersonalGuideSettingsSection } from "../apps/web/src/components/WebPersonalGuideSettingsSection";
import { useWebEmailPreferencesController } from "../apps/web/src/controllers/useWebEmailPreferencesController";
import { useCommunityAdminAnalyticsLifecycle } from "../shared/useCommunityAdminAnalyticsLifecycle";
import type { AuthSession } from "../shared/authCore";

function makeSession(userId: string, accessToken: string): AuthSession {
  return {
    access_token: accessToken,
    expires_at: Math.floor(Date.now() / 1000) + 300,
    user: { id: userId },
  };
}

beforeEach(() => {
  hookState.reset();
  loadEmailPrefsMock.mockReset();
  updatePreferenceMock.mockReset();
  getGlobalGuideSettingsMock.mockReset();
  saveGlobalGuideSettingsMock.mockReset();
});

describe("token-rotation stability guardrails", () => {
  test("useWebEmailPreferencesController does not re-fetch on routine token rotations for the same user", async () => {
    loadEmailPrefsMock.mockResolvedValue({ weeklyDigestEnabled: true, founderAdminEmailsEnabled: true, mentionEmailsEnabled: true });

    // Initial mount
    hookState.beginRender();
    useWebEmailPreferencesController({
      session: makeSession("user_a", "tok_1"),
      isEnabled: true,
    });
    hookState.flushEffects();
    await Promise.resolve();
    expect(loadEmailPrefsMock).toHaveBeenCalledTimes(1);

    // 5 consecutive token rotations for the same signed-in user must trigger 0 reloads
    for (let i = 2; i <= 6; i += 1) {
      hookState.beginRender();
      useWebEmailPreferencesController({
        session: makeSession("user_a", `tok_${i}`),
        isEnabled: true,
      });
      hookState.flushEffects();
      await Promise.resolve();
    }
    expect(loadEmailPrefsMock).toHaveBeenCalledTimes(1);

    // Switching to a different user MUST reload cleanly
    hookState.beginRender();
    useWebEmailPreferencesController({
      session: makeSession("user_b", "tok_b1"),
      isEnabled: true,
    });
    hookState.flushEffects();
    await Promise.resolve();
    expect(loadEmailPrefsMock).toHaveBeenCalledTimes(2);

    // Signing out resets state cleanly and triggers 0 loads
    hookState.beginRender();
    useWebEmailPreferencesController({
      session: null,
      isEnabled: true,
    });
    hookState.flushEffects();
    expect(loadEmailPrefsMock).toHaveBeenCalledTimes(2);
  });

  test("useCommunityAdminAnalyticsLifecycle does not re-fire analytics RPCs on routine token rotations", () => {
    const loadAnalytics = vi.fn();
    const resetAnalytics = vi.fn();

    hookState.beginRender();
    useCommunityAdminAnalyticsLifecycle({
      activePage: "community",
      communityTab: "analytics",
      session: makeSession("user_a", "tok_1"),
      activeCommunityId: "comm_1",
      canViewActiveCommunityAnalytics: true,
      communityAnalyticsRange: "30d",
      loadCommunityAnalytics: loadAnalytics,
      resetCommunityAnalytics: resetAnalytics,
    });
    hookState.flushEffects();
    expect(loadAnalytics).toHaveBeenCalledTimes(1);

    // Rotate access token 5 times: 0 additional analytics RPCs
    for (let i = 2; i <= 6; i += 1) {
      hookState.beginRender();
      useCommunityAdminAnalyticsLifecycle({
        activePage: "community",
        communityTab: "analytics",
        session: makeSession("user_a", `tok_${i}`),
        activeCommunityId: "comm_1",
        canViewActiveCommunityAnalytics: true,
        communityAnalyticsRange: "30d",
        loadCommunityAnalytics: loadAnalytics,
        resetCommunityAnalytics: resetAnalytics,
      });
      hookState.flushEffects();
    }
    expect(loadAnalytics).toHaveBeenCalledTimes(1);

    // Changing user triggers a fresh load
    hookState.beginRender();
    useCommunityAdminAnalyticsLifecycle({
      activePage: "community",
      communityTab: "analytics",
      session: makeSession("user_b", "tok_b1"),
      activeCommunityId: "comm_1",
      canViewActiveCommunityAnalytics: true,
      communityAnalyticsRange: "30d",
      loadCommunityAnalytics: loadAnalytics,
      resetCommunityAnalytics: resetAnalytics,
    });
    hookState.flushEffects();
    expect(loadAnalytics).toHaveBeenCalledTimes(2);
  });

  test("WebPersonalGuideSettingsSection preserves unsaved Soul draft and avoids reloads on token rotation", async () => {
    getGlobalGuideSettingsMock.mockResolvedValue({
      soul_md: "Saved server soul",
      allow_post: false,
      allow_message: false,
      coach_muted: false,
      soul_max_chars: 1600,
    });

    hookState.beginRender();
    WebPersonalGuideSettingsSection({ session: makeSession("user_a", "tok_1") });
    hookState.flushEffects();
    await Promise.resolve();
    expect(getGlobalGuideSettingsMock).toHaveBeenCalledTimes(1);

    // Simulate user typing into the Soul textarea (slot index 1 holds soulDraft).
    hookState.slots[1].value = "Unsaved edits in progress";

    // Rotate access token 5 times: must NOT refetch or clobber unsaved soulDraft!
    for (let i = 2; i <= 6; i += 1) {
      hookState.beginRender();
      WebPersonalGuideSettingsSection({ session: makeSession("user_a", `tok_${i}`) });
      hookState.flushEffects();
      await Promise.resolve();
    }
    expect(getGlobalGuideSettingsMock).toHaveBeenCalledTimes(1);
    expect(hookState.slots[1].value).toBe("Unsaved edits in progress");

    // Switching to another user resets the draft and loads the new user's settings
    getGlobalGuideSettingsMock.mockResolvedValueOnce({
      soul_md: "User B soul",
      allow_post: false,
      allow_message: false,
      coach_muted: false,
      soul_max_chars: 1600,
    });
    hookState.beginRender();
    WebPersonalGuideSettingsSection({ session: makeSession("user_b", "tok_b1") });
    hookState.flushEffects();
    await Promise.resolve();
    expect(getGlobalGuideSettingsMock).toHaveBeenCalledTimes(2);
    expect(hookState.slots[1].value).toBe("User B soul");
  });
});
