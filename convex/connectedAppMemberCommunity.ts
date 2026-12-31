import { ConvexError } from "convex/values";
import { MAX_PRIVATE_COMMUNITY_CHANNELS } from "../shared/communityChannelCapacity";
import { normalizeCommunityEventTimeZone } from "../shared/communityEventTime";
import { normalizeCallRoomProvider } from "../shared/polynetCallRoom";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { connectedMemberRoom } from "./communityCallRooms";
import { getCommunityChannelCapabilities, type ChannelActor } from "./communityChannelAccess";
import { eventViewer } from "./communityEventAudience";
import { communityEventOccurrenceStarts, listCommunityEventExpansionCandidates } from "./communityEvents";
import { memberGrants, podVisibilityOf, queuePodRequest } from "./communityPods";
import { podPriceOf } from "./communityPodPayments";
import type { ConnectedMemberActor } from "./connectedAppMemberAccess";
import { safeMemberUrl } from "./connectedAppMemberLearning";
import type { MemberPage } from "./connectedAppMemberPages";
import type { MemberRead } from "./connectedAppMemberRequest";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";

const DAY = 86_400_000;
function notFound(): never { throw new ConvexError("resource_not_found"); }

function communityUrl(slug: string) {
  let origin: string;
  try { origin = readCanonicalPublicAppOrigin(); } catch { origin = "https://www.polynet.ai"; }
  return origin + "/c/" + encodeURIComponent(slug);
}

export function memberPodsRead(ctx: QueryCtx, actor: ConnectedMemberActor, channelActor: ChannelActor) {
  const { communityId, userId } = actor;
  async function visible(channel: Doc<"communityChannels">) {
    if (channel.communityId !== communityId || channel.status !== "active" || channel.accessMode !== "restricted") return null;
    const channelId = channel._id;
    const [record, caps] = await Promise.all([
      ctx.db.query("communityPods").withIndex("by_community_channel",
        q => q.eq("communityId", communityId).eq("channelId", channelId)).unique(),
      getCommunityChannelCapabilities({ ctx, channel, actor: channelActor }),
    ]);
    const inside = caps.canRead;
    if (!inside && podVisibilityOf(record) !== "listed") return null;
    const admission = inside ? "member" : podPriceOf(record) ? "paid" : "request";
    const request = inside ? null : await ctx.db.query("communityPodRequests").withIndex("by_channel_user",
      q => q.eq("channelId", channelId).eq("userId", userId)).unique();
    const status = request?.status;
    const pod = {
      slug: channel.slug, name: channel.name, purpose: record?.purpose ?? "", inside, admission,
      request_status: status === "waitlist" || status === "pending" ? status : null,
    };
    return { _id: channelId, pod, seats: record?.seats };
  }
  async function bySlug(slug: string) {
    const channel = await ctx.db.query("communityChannels")
      .withIndex("by_community_slug", q => q.eq("communityId", communityId).eq("slug", slug)).unique();
    return (channel && await visible(channel)) ?? notFound();
  }
  return {
    bySlug,
    async list(page: MemberPage) {
      const channels = await ctx.db.query("communityChannels").withIndex("by_community_access_status_position",
        q => q.eq("communityId", communityId).eq("accessMode", "restricted").eq("status", "active"))
        .take(MAX_PRIVATE_COMMUNITY_CHANNELS);
      const rows = (await Promise.all(channels.map(visible))).filter(row => row !== null);
      return page.directory(rows, async row => row.pod);
    },
  };
}

export function memberPods(ctx: MutationCtx, actor: ConnectedMemberActor, channelActor: ChannelActor) {
  const { communityId, userId } = actor;
  const reader = memberPodsRead(ctx, actor, channelActor);
  return {
    ...reader,
    async join(slug: string, communitySlug: string, replay?: { channelId?: string; data: unknown }) {
      const { _id: channelId, pod, seats } = await reader.bySlug(slug);
      if (replay && replay.channelId !== channelId) return notFound();
      if (pod.admission === "paid") return {
        error: "pod_payment_required", admission_url: communityUrl(communitySlug) + "/pods/" + encodeURIComponent(pod.slug),
      };
      if (replay) return { channelId, data: replay.data };
      const status = pod.inside ? "member" : await queuePodRequest(ctx, communityId, channelId, userId, seats,
        (await memberGrants(ctx, channelId)).length);
      return { channelId, data: { pod: { ...pod, request_status: status === "member" ? null : status }, status } };
    },
  };
}

export async function memberEvents(ctx: QueryCtx, actor: ConnectedMemberActor, request: MemberRead, page: MemberPage) {
  const { communityId, userId } = actor;
  const visible = eventViewer(ctx, communityId, userId, undefined, actor.principalKind);
  type Event = Parameters<typeof communityEventOccurrenceStarts>[0];
  async function occurrence(row: Event, at: number) {
    const channel = row.podChannelId ? await ctx.db.get(row.podChannelId) as Doc<"communityChannels"> | null : null;
    const provider = normalizeCallRoomProvider(row.callRoomProvider);
    return {
      event_id: String(row._id), title: row.title, description_md: row.descriptionMd ?? null,
      starts_at: new Date(at).toISOString(), is_recurring_instance: at !== row.startsAt,
      ends_at: row.endsAt === undefined ? null : new Date(at + Math.max(0, row.endsAt - row.startsAt)).toISOString(),
      timezone: normalizeCommunityEventTimeZone(row.timezone), pod_slug: channel?.slug ?? null,
      provider, external_url: provider === "external" ? safeMemberUrl(row.url) : null,
    };
  }
  if (request.route === "event") {
    const id = ctx.db.normalizeId("communityEvents", request.target);
    const row = id && await ctx.db.get(id);
    const at = request.occurrence!;
    if (!row || row.communityId !== communityId || !await visible(row) ||
        !communityEventOccurrenceStarts(row, { startMs: at, endMs: at, includeCancelled: false, limit: 1 }).length) {
      return notFound();
    }
    return occurrence(row, at);
  }
  // Freeze the default clock in the signed cursor. Resume by time + series id
  // so cancellations or a lost pod seat never shift the following page.
  const after: { startMs: number; at: number; id: string } | null = page.position && JSON.parse(page.position);
  const startMs = request.from ?? after?.startMs ?? Date.now();
  const endMs = request.to ?? startMs + 30 * DAY;
  if (endMs <= startMs || endMs - startMs > 90 * DAY) throw new ConvexError("invalid_request");
  const window = { startMs, endMs, includeCancelled: false, overlap: true };
  const rows = await listCommunityEventExpansionCandidates({ ctx, communityId, ...window });
  const matches: { row: Event; at: number; id: string }[] = [];
  for (const row of rows) {
    if (!await visible(row)) continue;
    const id = String(row._id);
    const notBefore = after ? after.at + (id <= after.id ? 1 : 0) : undefined;
    const starts = communityEventOccurrenceStarts(row, { ...window, notBefore, limit: page.limit + 1 });
    for (const at of starts.slice(0, page.limit + 1)) matches.push({ row, at, id });
  }
  matches.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const last = matches[page.limit - 1];
  const next = matches.length > page.limit ? JSON.stringify({ startMs, at: last.at, id: last.id }) : null;
  return page.page(await Promise.all(matches.slice(0, page.limit).map(item => occurrence(item.row, item.at))), next);
}

export async function memberRoomStatus(ctx: QueryCtx, actor: ConnectedMemberActor, target: string, at: number) {
  try {
    const { status } = await connectedMemberRoom(ctx, actor, target, at);
    return {
      can_join_now: status.can_join_now, blocked_reason: status.join_blocked_reason,
      recording: status.auto_record, transcription: status.auto_transcribe, call_visibility: status.call_visibility,
    };
  } catch (error) {
    if (error instanceof Error && error.message === "community_event_not_found") return notFound();
    throw error;
  }
}

export async function issueCallHandoff(
  ctx: MutationCtx, actor: ConnectedMemberActor, communitySlug: string, target: string, occurrenceStartsAtMs: number,
  receiptKey: string, tokenHash: string | undefined,
) {
  if (!tokenHash || !/^[a-f0-9]{64}$/.test(tokenHash)) throw new ConvexError("invalid_request");
  const { sessionId, appId, communityId, userId } = actor;
  const eventId = ctx.db.normalizeId("communityEvents", target);
  if (!eventId) return notFound();
  const status = await memberRoomStatus(ctx, actor, target, occurrenceStartsAtMs);
  if (!status.can_join_now) return { error: "call_room_unavailable", blocked_reason: status.blocked_reason };
  const previous = await ctx.db.query("connectedAppCallHandoffs").withIndex("by_session_event",
    q => q.eq("sessionId", sessionId).eq("eventId", eventId).eq("receiptKey", receiptKey).eq("redeemedAt", undefined)).unique();
  const createdAt = Date.now();
  const expiresAt = createdAt + 60_000;
  const row = { tokenHash, appId, sessionId, communityId, userId, eventId, occurrenceStartsAtMs, receiptKey, createdAt, expiresAt };
  // Rotate the sole unconsumed digest in place on replay.
  if (previous) await ctx.db.replace(previous._id, row);
  else await ctx.db.insert("connectedAppCallHandoffs", row);
  return { data: {
    join_url: communityUrl(communitySlug) + "/call", expires_at: new Date(expiresAt).toISOString(), role: "participant",
  } };
}
