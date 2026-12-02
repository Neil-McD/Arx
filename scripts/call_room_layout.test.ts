import { describe, expect, test } from "vitest";
import { CALL_TILE_GAP, fitTiles } from "../apps/web/src/v1/callRoomLayout";

describe("Polynet Room grid (Meet's layout rule)", () => {
  test("keeps tiles 16:9 and inside the stage", () => {
    for (const count of [1, 2, 3, 4, 5, 6, 9, 10, 16]) {
      const fit = fitTiles(count, 1400, 780, 4);
      const rows = Math.ceil(count / fit.cols);
      expect(Math.abs(fit.w / fit.h - 16 / 9)).toBeLessThan(0.02);
      expect(fit.cols * fit.w + (fit.cols - 1) * CALL_TILE_GAP).toBeLessThanOrEqual(1400);
      expect(rows * fit.h + (rows - 1) * CALL_TILE_GAP).toBeLessThanOrEqual(780);
    }
  });

  test("picks the column count that makes tiles largest", () => {
    // Two tiles on a wide stage sit side by side, not stacked as tall strips.
    expect(fitTiles(2, 1400, 780, 4).cols).toBe(2);
    expect(fitTiles(4, 1400, 780, 4).cols).toBe(2);
    expect(fitTiles(9, 1400, 780, 4).cols).toBe(3);
    expect(fitTiles(16, 1400, 780, 4).cols).toBe(4);
  });

  test("a phone never goes past two columns", () => {
    expect(fitTiles(6, 380, 640, 2).cols).toBeLessThanOrEqual(2);
  });
});
