const RASTER_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

const MAX_CACHE_ENTRIES = 160;
const FRESH_PROTECTION_MS = 10_000;

let activeSessionKey: string | null = null;
const cache = new Map<string, { url: string; at: number }>();
const inflight = new Map<string, Promise<string>>();
const refCounts = new Map<string, number>();

export function syncProtectedBlobCache(sessionKey: string | null): void {
  if (activeSessionKey === sessionKey) return;
  for (const entry of cache.values()) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      /* ignore */
    }
  }
  cache.clear();
  inflight.clear();
  refCounts.clear();
  activeSessionKey = sessionKey;
}

export function evictUnusedProtectedBlobs(keepKey?: string): void {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (cache.size <= MAX_CACHE_ENTRIES) break;
    if (key === keepKey || (refCounts.get(key) ?? 0) > 0 || now - entry.at < FRESH_PROTECTION_MS) {
      continue;
    }
    cache.delete(key);
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      /* ignore */
    }
  }
}

export function getCachedProtectedBlobUrl(sessionKey: string | null, scopedKey: string): string | null {
  syncProtectedBlobCache(sessionKey);
  if (!sessionKey) return null;
  const fullKey = `${sessionKey}:${scopedKey}`;
  const hit = cache.get(fullKey);
  if (!hit) return null;
  cache.delete(fullKey);
  cache.set(fullKey, hit);
  return hit.url;
}

export function retainProtectedBlobKeys(sessionKey: string | null, scopedKeys: readonly string[]): () => void {
  if (!sessionKey || scopedKeys.length === 0) return () => undefined;
  const fullKeys = scopedKeys.map((scopedKey) => `${sessionKey}:${scopedKey}`);
  for (const fullKey of fullKeys) {
    refCounts.set(fullKey, (refCounts.get(fullKey) ?? 0) + 1);
  }
  return () => {
    for (const fullKey of fullKeys) {
      const next = (refCounts.get(fullKey) ?? 1) - 1;
      if (next <= 0) refCounts.delete(fullKey);
      else refCounts.set(fullKey, next);
    }
    evictUnusedProtectedBlobs();
  };
}

export function resolveSafeRasterImageMime(
  mimeHint: string | null | undefined,
  blobType: string | null | undefined,
  fileName?: string | null,
): string {
  const raw = String(mimeHint || blobType || "").trim().toLowerCase();
  if (raw.startsWith("image/") && !raw.includes("svg")) return raw;
  const ext = fileName ? RASTER_EXT.exec(fileName)?.[1]?.toLowerCase() ?? "" : "";
  return MIME_BY_EXT[ext] ?? "image/png";
}

export function loadProtectedImageBlobUrl(params: {
  sessionKey: string;
  scopedKey: string;
  loader: () => Promise<Blob>;
  mimeHint?: string | null;
  fileName?: string | null;
}): Promise<string> {
  syncProtectedBlobCache(params.sessionKey);
  const fullKey = `${params.sessionKey}:${params.scopedKey}`;
  const hit = cache.get(fullKey);
  if (hit) {
    cache.delete(fullKey);
    cache.set(fullKey, hit);
    return Promise.resolve(hit.url);
  }
  const existing = inflight.get(fullKey);
  if (existing) return existing;
  const task = params
    .loader()
    .then((bytes) => {
      if (activeSessionKey !== params.sessionKey) throw new Error("stale_session");
      const mime = resolveSafeRasterImageMime(params.mimeHint, bytes.type, params.fileName);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      cache.set(fullKey, { url, at: Date.now() });
      evictUnusedProtectedBlobs(fullKey);
      return url;
    })
    .finally(() => {
      inflight.delete(fullKey);
    });
  inflight.set(fullKey, task);
  return task;
}

export function dropProtectedBlobUrl(sessionKey: string | null, scopedKey: string): void {
  if (!sessionKey) return;
  const fullKey = `${sessionKey}:${scopedKey}`;
  const existing = cache.get(fullKey);
  if (existing && (refCounts.get(fullKey) ?? 0) <= 0) {
    cache.delete(fullKey);
    try {
      URL.revokeObjectURL(existing.url);
    } catch {
      /* ignore */
    }
  }
}

export function clampedMediaAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
): string | undefined {
  if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
    return undefined;
  }
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
  const clamped = Math.max(0.55, Math.min(2.4, ratio));
  return `${Number(clamped.toFixed(4))}`;
}
