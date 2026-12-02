// Meet's grid rule: try each column count and keep the one that makes 16:9
// tiles largest inside the stage; the caller centres the last row.
export const CALL_TILE_GAP = 10;

export function fitTiles(count: number, width: number, height: number, maxCols: number): { cols: number; w: number; h: number } {
  const n = Math.max(1, Math.floor(count));
  let best = { cols: 1, w: 0 };
  for (let cols = 1; cols <= Math.max(1, Math.min(n, maxCols)); cols += 1) {
    const rows = Math.ceil(n / cols);
    const w = Math.min((width - CALL_TILE_GAP * (cols - 1)) / cols, ((height - CALL_TILE_GAP * (rows - 1)) / rows) * (16 / 9));
    if (w > best.w) best = { cols, w };
  }
  const w = Math.max(0, Math.floor(best.w));
  return { cols: best.cols, w, h: Math.max(0, Math.floor((w * 9) / 16)) };
}
