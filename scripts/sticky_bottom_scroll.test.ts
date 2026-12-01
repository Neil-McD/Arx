import { describe, expect, it } from "vitest";
import {
  computeDistanceFromBottom,
  computePrependedScrollTop,
  DEFAULT_NEAR_BOTTOM_THRESHOLD_PX,
  isWithinNearBottom,
} from "../shared/useStickyBottomScroll";

describe("useStickyBottomScroll geometry helpers", () => {
  it("computes distance from bottom and near-bottom pinning threshold accurately", () => {
    expect(
      computeDistanceFromBottom({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 }),
    ).toBe(0);
    expect(
      isWithinNearBottom({ scrollHeight: 2000, scrollTop: 1410, clientHeight: 500 }),
    ).toBe(true);
    expect(
      isWithinNearBottom({
        scrollHeight: 2000,
        scrollTop: 1500 - DEFAULT_NEAR_BOTTOM_THRESHOLD_PX - 1,
        clientHeight: 500,
      }),
    ).toBe(false);
    // Clamps overscroll bounce at 0
    expect(
      computeDistanceFromBottom({ scrollHeight: 500, scrollTop: 50, clientHeight: 600 }),
    ).toBe(0);
  });

  it("preserves exact viewport anchor when older messages are prepended above", () => {
    const anchor = { scrollHeight: 1200, scrollTop: 80 };
    // 1800px of older messages prepended -> scrollHeight becomes 3000 -> scrollTop shifts +1800 to 1880
    expect(computePrependedScrollTop(anchor, 3000)).toBe(1880);
    // Never goes negative if content shrank
    expect(computePrependedScrollTop({ scrollHeight: 1200, scrollTop: 20 }, 600)).toBe(0);
  });
});
