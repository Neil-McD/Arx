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
import { ConvexError } from "convex/values";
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

type ChangesCursorState = { at: number };

function parseChangesCursor(position: string | null): ChangesCursorState | null {
  if (position === null) return null;
  try {
    const parsed = JSON.parse(position) as Partial<ChangesCursorState>;
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at) || parsed.at < 0) {
      throw new Error("bad_cursor");
    }
    return { at: Math.floor(parsed.at) };
  } catch {
    throw new ConvexError("invalid_cursor");
  }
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
    const resetPage = await page.page<MemberChangeDto>([], JSON.stringify({ at: nowMs }));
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
    const newestFirst = Array.from(merged.values()).sort(
      (a, b) => b.at - a.at || (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
    );
    const visible: Doc<"communityChanges">[] = [];
    for (const row of newestFirst) {
      if (await isVisible(row)) {
        visible.push(row);
        if (visible.length >= page.limit) break;
      }
    }
    visible.reverse();
    const anchorAt = Math.max(nowMs, visible.length > 0 ? visible[visible.length - 1].at : nowMs);
    const wrapped = await page.page(visible.map(toDto), JSON.stringify({ at: anchorAt }));
    return {
      items: wrapped.items,
      next_cursor: wrapped.next_cursor,
      has_more: false,
      reset_required: false,
    };
  }

  // Incremental poll with signed cursor: rescan with 10s overlap so out-of-order
  // commits across concurrent Convex transactions are never dropped.
  const scanFrom = Math.max(0, cursorState.at - COMMUNITY_CHANGES_OVERLAP_MS);
  const [communityRows, userRows] = await Promise.all([
    ctx.db
      .query("communityChanges")
      .withIndex("by_community_at", (q) => q.eq("communityId", communityId).gte("at", scanFrom))
      .order("asc")
      .take(COMMUNITY_CHANGES_SCAN_LIMIT),
    ctx.db
      .query("communityChanges")
      .withIndex("by_user_at", (q) =>
        q.eq("communityId", communityId).eq("userId", userId).gte("at", scanFrom),
      )
      .order("asc")
      .take(COMMUNITY_CHANGES_USER_SCAN_LIMIT),
  ]);

  const merged = new Map<string, Doc<"communityChanges">>();
  for (const row of [...communityRows, ...userRows]) {
    merged.set(String(row._id), row);
  }
  const ordered = Array.from(merged.values()).sort(
    (a, b) => a.at - b.at || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );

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

  const scanSaturated = communityRows.length >= COMMUNITY_CHANGES_SCAN_LIMIT;
  const hasMore = hasMoreVisible || scanSaturated;
  const lastScannedAt = ordered.length > 0 ? ordered[ordered.length - 1].at : null;
  const nextAt = hasMoreVisible
    ? Math.max(cursorState.at, visible[visible.length - 1].at)
    : scanSaturated && lastScannedAt !== null
      ? Math.max(cursorState.at, lastScannedAt)
      : Math.max(cursorState.at, lastScannedAt ?? nowMs, nowMs);

  const wrapped = await page.page(visible.map(toDto), JSON.stringify({ at: nextAt }));
  return {
    items: wrapped.items,
    next_cursor: wrapped.next_cursor,
    has_more: hasMore,
    reset_required: false,
  };
}

export const purgeExpiredCommunityChangesInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - COMMUNITY_CHANGES_RETENTION_MS;
    const expired = await ctx.db
      .query("communityChanges")
      .withIndex("by_at", (q) => q.lt("at", cutoff))
      .take(COMMUNITY_CHANGES_PURGE_BATCH);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }
    return { deleted: expired.length };
  },
});
