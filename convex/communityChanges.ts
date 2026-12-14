// Append-only invalidation hint feed (`communityChanges`) for connected-app
// member clients (`GET /apps/v1/member/changes?cursor=`, Phase 1 Slice 1.4).
//
// Invariants:
// - Written by canonical domain owners so Studio, MCP, Guide, and connected-app
//   writes all appear uniformly (core-contract invariant 3).
// - Rows are hints ("refetch object X"), never canonical payloads. Duplicates
//   are harmless; cursors rescan with a 10s overlap so out-of-order commits
//   across concurrent mutations are never skipped without a shared sequence row.
// - Live audience checks (community / channel / user) run at read time.
// - Retained for 7 days; older cursors return `reset_required: true`.
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { getCommunityChannelCapabilities, type ChannelActor } from "./communityChannelAccess";
import type { ConnectedMemberActor } from "./connectedAppMemberAccess";
import type { MemberPage } from "./connectedAppMemberPages";

export const COMMUNITY_CHANGES_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const COMMUNITY_CHANGES_OVERLAP_MS = 10_000;
export const COMMUNITY_CHANGES_SCAN_LIMIT = 200;
export const COMMUNITY_CHANGES_USER_SCAN_LIMIT = 50;
export const COMMUNITY_CHANGES_PURGE_BATCH = 200;
export const COMMUNITY_CHANGES_PURGE_MAX_CHAIN = 20;

export type CommunityChangeKind = Doc<"communityChanges">["kind"];
export type CommunityChangeObjectType = Doc<"communityChanges">["objectType"];
export type CommunityChangeAudience = Doc<"communityChanges">["audience"];

export interface RecordCommunityChangeInput {
  communityId: Id<"communities">;
  kind: CommunityChangeKind;
  objectType: CommunityChangeObjectType;
  objectId: string;
  parentId?: string;
  channelId?: Id<"communityChannels">;
  audience: CommunityChangeAudience;
  userId?: Id<"users">;
  at?: number;
}

export async function recordCommunityChange(
  ctx: { db: any },
  input: RecordCommunityChangeInput,
): Promise<void> {
  const objectId = String(input.objectId ?? "").trim();
  if (!objectId) return;
  const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
  await ctx.db.insert("communityChanges", {
    communityId: input.communityId,
    at,
    kind: input.kind,
    objectType: input.objectType,
    objectId,
    ...(input.parentId ? { parentId: String(input.parentId) } : {}),
    ...(input.channelId ? { channelId: input.channelId } : {}),
    audience: input.audience,
    ...(input.userId ? { userId: input.userId } : {}),
  });
}

type ChangesCursorState =
  | { mode: "tail"; at: number }
  | {
      mode: "page";
      at: number;
      after_at: number;
      after_ct: number;
      after_id: string;
    };

function parseChangesCursor(position: string | null): ChangesCursorState | null {
  if (position === null) return null;
  try {
    const parsed = JSON.parse(position) as Record<string, unknown>;
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at) || parsed.at < 0) {
      throw new Error("bad_cursor");
    }
    const at = Math.floor(parsed.at);
    if (parsed.mode === "page") {
      if (
        typeof parsed.after_at !== "number" ||
        !Number.isFinite(parsed.after_at) ||
        parsed.after_at < 0 ||
        typeof parsed.after_ct !== "number" ||
        !Number.isFinite(parsed.after_ct) ||
        parsed.after_ct < 0 ||
        typeof parsed.after_id !== "string" ||
        !parsed.after_id
      ) {
        throw new Error("bad_cursor");
      }
      return {
        mode: "page",
        at,
        after_at: Math.floor(parsed.after_at),
        after_ct: parsed.after_ct,
        after_id: parsed.after_id,
      };
    }
    if (parsed.mode !== undefined && parsed.mode !== "tail") {
      throw new Error("bad_cursor");
    }
    return { mode: "tail", at };
  } catch {
    throw new ConvexError("invalid_cursor");
  }
}

function compareChangeRows(a: Doc<"communityChanges">, b: Doc<"communityChanges">): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a._creationTime !== b._creationTime) return a._creationTime - b._creationTime;
  const aId = String(a._id);
  const bId = String(b._id);
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function isRowAfterBoundary(
  row: Doc<"communityChanges">,
  afterAt: number,
  afterCt: number,
  afterId: string,
): boolean {
  if (row.at !== afterAt) return row.at > afterAt;
  if (row._creationTime !== afterCt) return row._creationTime > afterCt;
  return String(row._id) > afterId;
}

async function queryCommunityAfter(
  ctx: QueryCtx,
  communityId: Id<"communities">,
  afterAt: number,
  afterCt: number,
  afterId: string,
  limit: number,
): Promise<Doc<"communityChanges">[]> {
  // Include `_creationTime >= afterCt` at `afterAt` so even synthetic same-`_creationTime`
  // ties in tests still advance cleanly by `_id`.
  const sameAtRaw = await ctx.db
    .query("communityChanges")
    .withIndex("by_community_at", (q) =>
      q.eq("communityId", communityId).eq("at", afterAt).gte("_creationTime", afterCt),
    )
    .order("asc")
    .take(limit + 1);
  const sameAt = sameAtRaw
    .filter((row) => isRowAfterBoundary(row, afterAt, afterCt, afterId))
    .slice(0, limit);
  if (sameAt.length >= limit) return sameAt;
  const laterAt = await ctx.db
    .query("communityChanges")
    .withIndex("by_community_at", (q) => q.eq("communityId", communityId).gt("at", afterAt))
    .order("asc")
    .take(limit - sameAt.length);
  return [...sameAt, ...laterAt];
}

async function queryUserAfter(
  ctx: QueryCtx,
  communityId: Id<"communities">,
  userId: Id<"users">,
  afterAt: number,
  afterCt: number,
  afterId: string,
  limit: number,
): Promise<Doc<"communityChanges">[]> {
  const sameAtRaw = await ctx.db
    .query("communityChanges")
    .withIndex("by_user_at", (q) =>
      q
        .eq("communityId", communityId)
        .eq("userId", userId)
        .eq("at", afterAt)
        .gte("_creationTime", afterCt),
    )
    .order("asc")
    .take(limit + 1);
  const sameAt = sameAtRaw
    .filter((row) => isRowAfterBoundary(row, afterAt, afterCt, afterId))
    .slice(0, limit);
  if (sameAt.length >= limit) return sameAt;
  const laterAt = await ctx.db
    .query("communityChanges")
    .withIndex("by_user_at", (q) =>
      q.eq("communityId", communityId).eq("userId", userId).gt("at", afterAt),
    )
    .order("asc")
    .take(limit - sameAt.length);
  return [...sameAt, ...laterAt];
}

export type MemberChangeDto = {
  id: string;
  at_ms: number;
  kind: CommunityChangeKind;
  object_type: CommunityChangeObjectType;
  object_id: string;
  parent_id: string | null;
  channel_id: string | null;
};

export async function readMemberChanges(
  ctx: QueryCtx,
  actor: ConnectedMemberActor,
  channelActor: ChannelActor,
  page: MemberPage,
  nowMs = Date.now(),
): Promise<{
  items: MemberChangeDto[];
  next_cursor: string | null;
  has_more: boolean;
  reset_required: boolean;
}> {
  const { communityId, userId } = actor;
  const cursorState = parseChangesCursor(page.position);

  // Cursor older than 7-day retention window -> tell client to do a clean resync.
  if (cursorState && nowMs - cursorState.at > COMMUNITY_CHANGES_RETENTION_MS) {
    const resetPage = await page.page<MemberChangeDto>(
      [],
      JSON.stringify({ mode: "tail", at: nowMs }),
    );
    return {
      items: [],
      next_cursor: resetPage.next_cursor,
      has_more: false,
      reset_required: true,
    };
  }

  const channelReadableCache = new Map<string, boolean>();
  async function canReadChannel(channelId: Id<"communityChannels"> | undefined): Promise<boolean> {
    if (!channelId) return false;
    const key = String(channelId);
    const cached = channelReadableCache.get(key);
    if (cached !== undefined) return cached;
    const channel = await ctx.db.get(channelId);
    if (!channel || channel.communityId !== communityId || channel.status !== "active") {
      channelReadableCache.set(key, false);
      return false;
    }
    const caps = await getCommunityChannelCapabilities({ ctx, channel, actor: channelActor });
    channelReadableCache.set(key, caps.canRead);
    return caps.canRead;
  }

  async function isVisible(row: Doc<"communityChanges">): Promise<boolean> {
    if (row.communityId !== communityId) return false;
    if (row.audience === "community") return true;
    if (row.audience === "user") return row.userId === userId;
    return await canReadChannel(row.channelId);
  }

  const toDto = (row: Doc<"communityChanges">): MemberChangeDto => ({
    id: String(row._id),
    at_ms: row.at,
    kind: row.kind,
    object_type: row.objectType,
    object_id: row.objectId,
    parent_id: row.parentId ?? null,
    channel_id: row.channelId ? String(row.channelId) : null,
  });

  // Initial sync (no cursor): establish a fresh cursor anchored at `nowMs` while
  // returning any recent visible changes in ascending order up to `page.limit`.
  if (!cursorState) {
    const retentionFloor = Math.max(0, nowMs - COMMUNITY_CHANGES_RETENTION_MS);
    const [communityRows, userRows] = await Promise.all([
      ctx.db
        .query("communityChanges")
        .withIndex("by_community_at", (q) => q.eq("communityId", communityId).gte("at", retentionFloor))
        .order("desc")
        .take(COMMUNITY_CHANGES_SCAN_LIMIT),
      ctx.db
        .query("communityChanges")
        .withIndex("by_user_at", (q) =>
          q.eq("communityId", communityId).eq("userId", userId).gte("at", retentionFloor),
        )
        .order("desc")
        .take(COMMUNITY_CHANGES_USER_SCAN_LIMIT),
    ]);

    const merged = new Map<string, Doc<"communityChanges">>();
    for (const row of [...communityRows, ...userRows]) {
      merged.set(String(row._id), row);
    }
    const newestFirst = Array.from(merged.values()).sort((a, b) => compareChangeRows(b, a));
    const visible: Doc<"communityChanges">[] = [];
    for (const row of newestFirst) {
      if (await isVisible(row)) {
        visible.push(row);
        if (visible.length >= page.limit) break;
      }
    }
    visible.reverse();
    const anchorAt = Math.max(nowMs, visible.length > 0 ? visible[visible.length - 1].at : nowMs);
    const wrapped = await page.page(
      visible.map(toDto),
      JSON.stringify({ mode: "tail", at: anchorAt }),
    );
    return {
      items: wrapped.items,
      next_cursor: wrapped.next_cursor,
      has_more: false,
      reset_required: false,
    };
  }

  // Incremental poll with signed cursor:
  // - `tail` mode rescans with a 10s overlap so out-of-order commits across
  //   concurrent mutations are never skipped.
  // - `page` mode drains strictly past `(after_at, after_ct, after_id)` with
  //   no overlap rescan so bursts, equal timestamps, or `limit: 1` never stall.
  const [communityRows, userRows] =
    cursorState.mode === "page"
      ? await Promise.all([
          queryCommunityAfter(
            ctx,
            communityId,
            cursorState.after_at,
            cursorState.after_ct,
            cursorState.after_id,
            COMMUNITY_CHANGES_SCAN_LIMIT,
          ),
          queryUserAfter(
            ctx,
            communityId,
            userId,
            cursorState.after_at,
            cursorState.after_ct,
            cursorState.after_id,
            COMMUNITY_CHANGES_USER_SCAN_LIMIT,
          ),
        ])
      : await Promise.all([
          ctx.db
            .query("communityChanges")
            .withIndex("by_community_at", (q) =>
              q
                .eq("communityId", communityId)
                .gte("at", Math.max(0, cursorState.at - COMMUNITY_CHANGES_OVERLAP_MS)),
            )
            .order("asc")
            .take(COMMUNITY_CHANGES_SCAN_LIMIT),
          ctx.db
            .query("communityChanges")
            .withIndex("by_user_at", (q) =>
              q
                .eq("communityId", communityId)
                .eq("userId", userId)
                .gte("at", Math.max(0, cursorState.at - COMMUNITY_CHANGES_OVERLAP_MS)),
            )
            .order("asc")
            .take(COMMUNITY_CHANGES_USER_SCAN_LIMIT),
        ]);

  // If either bounded scan saturated, clamp the merged view at the earlier
  // saturated row so the other index never advances the cursor past unread rows.
  let scanCutoff: Doc<"communityChanges"> | null = null;
  if (communityRows.length >= COMMUNITY_CHANGES_SCAN_LIMIT) {
    scanCutoff = communityRows[communityRows.length - 1];
  }
  if (userRows.length >= COMMUNITY_CHANGES_USER_SCAN_LIMIT) {
    const userLast = userRows[userRows.length - 1];
    if (!scanCutoff || compareChangeRows(userLast, scanCutoff) < 0) {
      scanCutoff = userLast;
    }
  }

  const merged = new Map<string, Doc<"communityChanges">>();
  for (const row of [...communityRows, ...userRows]) {
    if (scanCutoff && compareChangeRows(row, scanCutoff) > 0) continue;
    merged.set(String(row._id), row);
  }
  const ordered = Array.from(merged.values()).sort(compareChangeRows);

  const visible: Doc<"communityChanges">[] = [];
  let hasMoreVisible = false;
  for (const row of ordered) {
    if (!(await isVisible(row))) continue;
    if (visible.length < page.limit) {
      visible.push(row);
    } else {
      hasMoreVisible = true;
      break;
    }
  }

  const scanSaturated = scanCutoff !== null;
  const hasMore = hasMoreVisible || scanSaturated;
  let nextCursorState: ChangesCursorState;
  if (hasMoreVisible) {
    const last = visible[visible.length - 1];
    nextCursorState = {
      mode: "page",
      at: Math.max(cursorState.at, last.at),
      after_at: last.at,
      after_ct: last._creationTime,
      after_id: String(last._id),
    };
  } else if (scanSaturated && scanCutoff) {
    nextCursorState = {
      mode: "page",
      at: Math.max(cursorState.at, scanCutoff.at),
      after_at: scanCutoff.at,
      after_ct: scanCutoff._creationTime,
      after_id: String(scanCutoff._id),
    };
  } else {
    const lastScannedAt = ordered.length > 0 ? ordered[ordered.length - 1].at : null;
    nextCursorState = {
      mode: "tail",
      at: Math.max(cursorState.at, lastScannedAt ?? nowMs, nowMs),
    };
  }

  const wrapped = await page.page(visible.map(toDto), JSON.stringify(nextCursorState));
  return {
    items: wrapped.items,
    next_cursor: wrapped.next_cursor,
    has_more: hasMore,
    reset_required: false,
  };
}

export const purgeExpiredCommunityChangesInternal = internalMutation({
  args: {
    remainingChain: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const remainingChain =
      typeof args.remainingChain === "number" && Number.isFinite(args.remainingChain)
        ? Math.max(0, Math.min(COMMUNITY_CHANGES_PURGE_MAX_CHAIN, Math.floor(args.remainingChain)))
        : COMMUNITY_CHANGES_PURGE_MAX_CHAIN;
    const cutoff = Date.now() - COMMUNITY_CHANGES_RETENTION_MS;
    const expired = await ctx.db
      .query("communityChanges")
      .withIndex("by_at", (q) => q.lt("at", cutoff))
      .take(COMMUNITY_CHANGES_PURGE_BATCH);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }
    const scheduledMore =
      expired.length >= COMMUNITY_CHANGES_PURGE_BATCH && remainingChain > 0;
    if (scheduledMore) {
      await ctx.scheduler.runAfter(
        0,
        (internal as any).communityChanges.purgeExpiredCommunityChangesInternal,
        { remainingChain: remainingChain - 1 },
      );
    }
    return { deleted: expired.length, scheduledMore };
  },
});
