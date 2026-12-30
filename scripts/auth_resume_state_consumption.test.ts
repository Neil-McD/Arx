import { normalizeCreateCommunityIntentDraft } from "../shared/createCommunityIntent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  claimCommunityCreation,
  consumeAuthResumeStateIfCurrent,
  readAuthResumeState,
  storeAuthResumeState,
} from "../shared/authResumeState";

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth resume state consumption", () => {
  test("only the founder who began setup can resume the same draft after a reload", () => {
    storeAuthResumeState({ intent: { reason: "create_community", payload: { draft: null } } });
    const original = readAuthResumeState()!;
    const claimed = claimCommunityCreation(original, "founder");
    expect(claimed?.subject).toBe("founder");
    expect(consumeAuthResumeStateIfCurrent(original)).toBe(false);
    expect(claimCommunityCreation(readAuthResumeState()!, "someone-else")).toBeNull();
    expect(claimCommunityCreation(readAuthResumeState()!, "founder")).toEqual(claimed);
    expect(consumeAuthResumeStateIfCurrent(claimed!)).toBe(true);
  });

  test("consumes the same intent only after its continuation succeeds", () => {
    storeAuthResumeState(
      { intent: { reason: "try_polynet_free", payload: {} } },
      1_000,
    );
    const pending = readAuthResumeState(1_001);
    expect(pending).not.toBeNull();
    expect(consumeAuthResumeStateIfCurrent(pending!, 1_002)).toBe(true);
    expect(readAuthResumeState(1_003)).toBeNull();
  });

  test("an older continuation cannot clear a newer intent", () => {
    storeAuthResumeState(
      { intent: { reason: "try_polynet_free", payload: {} } },
      2_000,
    );
    const older = readAuthResumeState(2_001);
    expect(older).not.toBeNull();

    storeAuthResumeState(
      {
        intent: {
          reason: "create_community",
          payload: { draft: null },
        },
      },
      2_002,
    );

    expect(consumeAuthResumeStateIfCurrent(older!, 2_003)).toBe(false);
    expect(readAuthResumeState(2_004)?.intent).toEqual({
      reason: "create_community",
      payload: { draft: null },
    });
  });

  test("replacing the same intent in the same millisecond remains race-safe", () => {
    storeAuthResumeState(
      { intent: { reason: "try_polynet_free", payload: {} } },
      3_000,
    );
    const older = readAuthResumeState(3_000);
    expect(older?.created_at_ms).toBe(3_000);

    storeAuthResumeState(
      { intent: { reason: "try_polynet_free", payload: {} } },
      3_000,
    );

    expect(consumeAuthResumeStateIfCurrent(older!, 3_000)).toBe(false);
    expect(readAuthResumeState(3_000)?.created_at_ms).toBe(3_001);
  });
});

test.each([
  { monthlyCents: 2950, listed: true },
  { monthlyCents: null, listed: false },
  { monthlyCents: null, listed: true, instantJoin: true },
])("the founder offer survives sign-in %o", (offer) => {
  const draft = {
    name: "Swim", slug: "swim", slug_edited: true, visibility: "unlisted" as const, one_liner: "Meet weekly",
    launch: { about: "Morning swims", ...offer },
  };
  storeAuthResumeState({ intent: { reason: "create_community", payload: { draft } } }, 1000);
  expect(readAuthResumeState(1001)?.intent).toEqual({ reason: "create_community", payload: { draft } });
});

test("invalid access choices cannot resume as a different offer", () => {
  for (const choice of [{ instantJoin: "true", monthlyCents: null }, { instantJoin: true, monthlyCents: 2950 }]) {
    expect(normalizeCreateCommunityIntentDraft({
      name: "Swim", slug: "swim", launch: { about: "", listed: false, ...choice },
    })).toBeNull();
  }
});
