import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampedMediaAspectRatio,
  getCachedProtectedBlobUrl,
  loadProtectedImageBlobUrl,
  resolveSafeRasterImageMime,
  retainProtectedBlobKeys,
  syncProtectedBlobCache,
} from "../shared/protectedImageCache";

describe("protectedImageCache & aspect ratio helpers", () => {
  afterEach(() => {
    syncProtectedBlobCache(null);
    vi.restoreAllMocks();
  });

  it("clamps aspect ratios into a safe visual range and rejects invalid dimensions", () => {
    expect(clampedMediaAspectRatio(1600, 900)).toBe("1.7778");
    expect(clampedMediaAspectRatio(4000, 500)).toBe("2.4"); // ultra-wide clamped
    expect(clampedMediaAspectRatio(300, 3000)).toBe("0.55"); // ultra-tall clamped
    expect(clampedMediaAspectRatio(0, 500)).toBeUndefined();
    expect(clampedMediaAspectRatio(null, undefined)).toBeUndefined();
  });

  it("resolves safe raster MIME types and blocks SVG", () => {
    expect(resolveSafeRasterImageMime("image/webp", null, "photo.webp")).toBe("image/webp");
    expect(resolveSafeRasterImageMime("image/svg+xml", null, "evil.svg")).toBe("image/png");
    expect(resolveSafeRasterImageMime("", "", "pic.jpg")).toBe("image/jpeg");
  });

  it("deduplicates concurrent loads, caches across mounts, and revokes on session switch", async () => {
    let seq = 0;
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    const loader = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
    const [url1, url2] = await Promise.all([
      loadProtectedImageBlobUrl({ sessionKey: "user-1", scopedKey: "dm:a1", loader, mimeHint: "image/png" }),
      loadProtectedImageBlobUrl({ sessionKey: "user-1", scopedKey: "dm:a1", loader, mimeHint: "image/png" }),
    ]);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(url1).toBe("blob:test-1");
    expect(url2).toBe("blob:test-1");
    expect(getCachedProtectedBlobUrl("user-1", "dm:a1")).toBe("blob:test-1");

    const release = retainProtectedBlobKeys("user-1", ["dm:a1"]);
    release();

    // Switching sessions revokes previous user's object URLs immediately
    syncProtectedBlobCache("user-2");
    expect(revoked).toContain("blob:test-1");
    expect(getCachedProtectedBlobUrl("user-2", "dm:a1")).toBeNull();
  });
});
