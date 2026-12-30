import { internal } from "./_generated/api";
import { recordCommunityChange } from "./communityChanges";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { eventViewer, requirePodEventManager, visibleEvents } from "./communityEventAudience";
import { resolveAuthorizedCommunityChannel } from "./communityChannelCore";
import { resolveCommunityChannelActor } from "./communityChannelAccess";
import { readCallRecapForOccurrence } from "./communityCallMemory";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import {
  normalizeCallRoomProvider,
  normalizeCallVisibility,
} from "../shared/polynetCallRoom";
import { v } from "convex/values";
import { DEFAULT_COMMUNITY_EVENT_DURATION_MS } from "../shared/communityEventLifecycle";
import {
  normalizeIdValue,
  normalizeName,
  normalizeOptionalText,
  normalizeOptionalUrl,
  parseIsoMs,
  requireCommunityChatAccess,
  requireCommunityManager,
  resolveUserIdForAuthenticatedRequest,
  toIsoString,
} from "./communityCore";
import {
  formatCommunityEventZonedDateTime,
  getCommunityEventOccurrenceStartsInRange,
  isValidCommunityEventTimeZone,
  normalizeCommunityEventRecurrenceFrequency,
  normalizeCommunityEventRecurrenceInterval,
  normalizeCommunityEventTimeZone,
} from "../shared/communityEventTime";

type CancelledOccurrenceEntry = {
  startsAt: number;
  cancelledAt: number;
  cancelledByUserId?: any;
  note?: string;
};

type CommunityEventLike = {
  _id: any;
  communityId: any;
  createdByUserId: any;
  title: string;
  descriptionMd?: string;
  startsAt: number;
  endsAt?: number;
  timezone: string;
  locationType: "online" | "physical" | "tbd";
  locationLabel?: string;
  url?: string;
  callRoomProvider?: "external" | "polynet";
  callRecordingEnabled?: boolean;
  callVisibility?: "members" | "hosts_only";
  visibility: "members" | "public";
  status: "live" | "cancelled";
  cancellationNote?: string;
  cancelledAt?: number;
  cancelledOccurrences?: CancelledOccurrenceEntry[];
  recurrenceFrequency?: "none" | "daily" | "weekly" | "monthly";
  recurrenceInterval?: number;
  recurrenceUntil?: number;
  podChannelId?: any;
  // Filled by the member list only, for rows its viewer may see.
  podName?: string;
  podSlug?: string;
  createdAt: number;
  updatedAt: number;
};

// Builders change any event; a pod's hosts change their pod's calls.
async function requireEventManager(ctx: any, event: CommunityEventLike, userId: any) {
  if (event.podChannelId) {
    await requireCommunityChatAccess({ ctx, communityId: event.communityId, userId });
    await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId);
    return;
  }
  await requireCommunityManager({ ctx, communityId: event.communityId, userId });
}

const COMMUNITY_EVENT_LIST_STATUSES = ["live", "cancelled"] as const;
const COMMUNITY_EVENT_RECURRING_FREQUENCIES = ["daily", "weekly", "monthly"] as const;
const MAX_EVENT_WINDOW_CANDIDATES_PER_STATUS = 1000;
const MAX_RECURRING_EVENT_CANDIDATES_PER_STATUS_FREQUENCY = 1000;

function normalizeLocationType(raw: unknown): "online" | "physical" | "tbd" {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "online" || value === "physical") return value;
  return "tbd";
}

function normalizeVisibility(raw: unknown): "members" | "public" {
  return String(raw ?? "").trim().toLowerCase() === "public" ? "public" : "members";
}

function normalizeStatus(raw: unknown): "live" | "cancelled" {
  return String(raw ?? "").trim().toLowerCase() === "cancelled" ? "cancelled" : "live";
}

function requireIsoMs(raw: unknown, code: string): number {
  const parsed = parseIsoMs(raw);
  if (parsed === null) throw new Error(code);
  return parsed;
}

function parseOptionalIsoMs(raw: unknown, code: string): number | null {
  if (raw === null || typeof raw === "undefined") return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const parsed = parseIsoMs(raw);
  if (parsed === null) throw new Error(code);
  return parsed;
}

function requireCommunityEventTimeZone(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) return "UTC";
  if (!isValidCommunityEventTimeZone(value)) {
    throw new Error("community_event_timezone_invalid");
  }
  return value;
}

const MAX_CANCELLED_OCCURRENCES = 200;
const CANCELLED_OCCURRENCE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const UPCOMING_SERIES_LOOKAHEAD_MS = 366 * 24 * 60 * 60 * 1000;

function findCancelledOccurrence(
  row: CommunityEventLike,
  occurrenceStartsAt: number,
): CancelledOccurrenceEntry | null {
  for (const entry of row.cancelledOccurrences ?? []) {
    if (entry && entry.startsAt === occurrenceStartsAt) return entry;
  }
  return null;
}

function pruneCancelledOccurrences(
  entries: CancelledOccurrenceEntry[],
  nowMs: number,
): CancelledOccurrenceEntry[] {
  const cutoff = nowMs - CANCELLED_OCCURRENCE_RETENTION_MS;
  const byStartsAt = new Map<number, CancelledOccurrenceEntry>();
  for (const entry of entries) {
    if (!entry || typeof entry.startsAt !== "number" || !Number.isFinite(entry.startsAt)) continue;
    if (entry.startsAt < cutoff) continue;
    byStartsAt.set(entry.startsAt, entry);
  }
  return [...byStartsAt.values()]
    .sort((a, b) => a.startsAt - b.startsAt)
    .slice(-MAX_CANCELLED_OCCURRENCES);
}

export function isEventCancellationActive(
  event: CommunityEventLike | null | undefined,
  params: {
    scope: "occurrence" | "series";
    occurrenceStartsAt: number;
    cancelledAt: number;
  },
): boolean {
  if (!event || event.podChannelId) return false;
  if (params.scope === "series") {
    return event.status === "cancelled" && event.cancelledAt === params.cancelledAt;
  }
  if (event.status !== "live") return false;
  const match = findCancelledOccurrence(event, params.occurrenceStartsAt);
  return Boolean(match && match.cancelledAt === params.cancelledAt);
}

export async function isEventCancellationStillActive(
  ctx: any,
  params: {
    eventId: string;
    scope: "occurrence" | "series";
    occurrenceStartsAt: number;
    cancelledAt: number;
  },
): Promise<boolean> {
  const normalizedId = ctx.db.normalizeId("communityEvents", params.eventId);
  const event = normalizedId ? ((await ctx.db.get(normalizedId)) as CommunityEventLike | null) : null;
  return isEventCancellationActive(event, params);
}

export function findNextLiveOccurrenceStartsAt(
  row: CommunityEventLike,
  nowMs: number,
  options?: { includeOngoing?: boolean },
): number | null {
  if (row.status === "cancelled") return null;
  const includeOngoing = Boolean(options?.includeOngoing);
  const durationMs =
    typeof row.endsAt === "number"
      ? Math.max(0, row.endsAt - row.startsAt)
      : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
  const frequency = normalizeCommunityEventRecurrenceFrequency(row.recurrenceFrequency);
  if (frequency === "none") {
    if (includeOngoing) {
      return row.startsAt + durationMs > nowMs ? row.startsAt : null;
    }
    return row.startsAt >= nowMs ? row.startsAt : null;
  }
  const cancelledCount = row.cancelledOccurrences?.length ?? 0;
  const rangeStart = includeOngoing ? nowMs - durationMs + 1 : nowMs;
  const occurrences = getCommunityEventOccurrenceStartsInRange({
    startsAt: row.startsAt,
    rangeStart,
    rangeEnd: nowMs + UPCOMING_SERIES_LOOKAHEAD_MS,
    frequency,
    interval: normalizeCommunityEventRecurrenceInterval(row.recurrenceInterval),
    recurrenceUntil: typeof row.recurrenceUntil === "number" ? row.recurrenceUntil : null,
    timeZone: row.timezone,
    limit: 64 + cancelledCount,
  });
  for (const startsAt of occurrences) {
    if (findCancelledOccurrence(row, startsAt)) continue;
    if (includeOngoing && startsAt + durationMs <= nowMs) continue;
    return startsAt;
  }
  return null;
}

function mapCommunityEventRow(row: CommunityEventLike, occurrenceStartsAt?: number) {
  const startsAt = occurrenceStartsAt ?? row.startsAt;
  const durationMs = typeof row.endsAt === "number" ? Math.max(0, row.endsAt - row.startsAt) : null;
  const endsAt = durationMs === null ? null : startsAt + durationMs;
  const timeZone = normalizeCommunityEventTimeZone(row.timezone);
  const recurrenceFrequency = normalizeCommunityEventRecurrenceFrequency(row.recurrenceFrequency);
  const parentId = normalizeIdValue(row._id);
  const cancelledOccurrence =
    row.status === "live" && typeof occurrenceStartsAt === "number"
      ? findCancelledOccurrence(row, occurrenceStartsAt)
      : null;
  const effectiveStatus: "live" | "cancelled" =
    row.status === "cancelled" || Boolean(cancelledOccurrence) ? "cancelled" : "live";
  const cancellationScope: "series" | "occurrence" | null =
    row.status === "cancelled" ? "series" : cancelledOccurrence ? "occurrence" : null;
  const cancellationNote =
    row.status === "cancelled"
      ? (row.cancellationNote ?? null)
      : (cancelledOccurrence?.note ?? null);
  return {
    id: occurrenceStartsAt && occurrenceStartsAt !== row.startsAt ? `${parentId}:${occurrenceStartsAt}` : parentId,
    parent_event_id: parentId,
    community_id: normalizeIdValue(row.communityId),
    title: row.title,
    description_md: row.descriptionMd ?? null,
    starts_at: toIsoString(startsAt),
    ends_at: endsAt === null ? null : toIsoString(endsAt),
    starts_at_zoned: formatCommunityEventZonedDateTime(startsAt, timeZone),
    ends_at_zoned:
      endsAt === null
        ? null
        : formatCommunityEventZonedDateTime(endsAt, timeZone),
    series_starts_at: toIsoString(row.startsAt),
    series_ends_at: typeof row.endsAt === "number" ? toIsoString(row.endsAt) : null,
    timezone: timeZone,
    location_type: row.locationType,
    location_label: row.locationLabel ?? null,
    url: row.url ?? null,
    call_room_provider: row.callRoomProvider === "polynet" ? ("polynet" as const) : ("external" as const),
    call_recording_enabled: row.callRecordingEnabled !== false,
    call_visibility: row.callVisibility === "hosts_only" ? ("hosts_only" as const) : ("members" as const),
    visibility: row.visibility,
    // A pod's call (null for a community event).
    pod_channel_id: row.podChannelId ? normalizeIdValue(row.podChannelId) : null,
    pod_name: row.podName ?? null,
    pod_slug: row.podSlug ?? null,
    status: effectiveStatus,
    cancellation_scope: cancellationScope,
    cancellation_note: cancellationNote,
    recurrence_frequency: recurrenceFrequency,
    recurrence_interval: normalizeCommunityEventRecurrenceInterval(row.recurrenceInterval),
    recurrence_until: typeof row.recurrenceUntil === "number" ? toIsoString(row.recurrenceUntil) : null,
    is_recurring_instance: Boolean(occurrenceStartsAt && occurrenceStartsAt !== row.startsAt),
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
  };
}

// Expand only timestamps so paginated readers can merge series before
// formatting the visible page. notBefore resumes inside an overlap window.
export function communityEventOccurrenceStarts(row: CommunityEventLike, params: {
  startMs: number; endMs: number; includeCancelled: boolean; limit: number; overlap?: boolean; notBefore?: number;
}) {
  if (!params.includeCancelled && row.status === "cancelled") return [];
  const frequency = normalizeCommunityEventRecurrenceFrequency(row.recurrenceFrequency);
  const interval = normalizeCommunityEventRecurrenceInterval(row.recurrenceInterval);
  const recurrenceUntil = typeof row.recurrenceUntil === "number" ? row.recurrenceUntil : null;
  const cancelledCount = !params.includeCancelled ? (row.cancelledOccurrences?.length ?? 0) : 0;
  const first = params.overlap
    ? params.startMs - (typeof row.endsAt === "number" ? Math.max(0, row.endsAt - row.startsAt) : DEFAULT_COMMUNITY_EVENT_DURATION_MS) + 1
    : params.startMs;
  const occurrenceStarts = getCommunityEventOccurrenceStartsInRange({
    startsAt: row.startsAt,
    rangeStart: Math.max(first, params.notBefore ?? first),
    rangeEnd: params.overlap ? params.endMs - 1 : params.endMs,
    frequency,
    interval,
    recurrenceUntil,
    timeZone: row.timezone,
    limit: Math.max(1, params.limit) + cancelledCount,
  });
  return params.includeCancelled ? occurrenceStarts : occurrenceStarts.filter(at => !findCancelledOccurrence(row, at));
}

export function expandCommunityEventRows(params: {
  rows: CommunityEventLike[];
  startMs: number;
  endMs: number;
  includeCancelled: boolean;
  limit: number;
  overlap?: boolean;
}) {
  const expanded: ReturnType<typeof mapCommunityEventRow>[] = [];
  for (const row of params.rows) {
    const occurrenceStarts = communityEventOccurrenceStarts(row, {
      ...params, limit: params.limit - expanded.length + (params.overlap ? 1 : 0),
    });
    for (const occurrenceStartsAt of occurrenceStarts) {
      expanded.push(mapCommunityEventRow(row, occurrenceStartsAt));
      if (params.overlap && expanded.length > params.limit) {
        throw new Error("Too many events in this range. Select a narrower range.");
      }
      if (!params.overlap && expanded.length >= params.limit) break;
    }
  }
  return expanded
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))
    .slice(0, params.limit);
}

function listStatusesForEventQuery(includeCancelled: boolean): CommunityEventLike["status"][] {
  return includeCancelled ? [...COMMUNITY_EVENT_LIST_STATUSES] : ["live"];
}

function dedupeCommunityEventRows(rows: CommunityEventLike[]): CommunityEventLike[] {
  const rowsById = new Map<string, CommunityEventLike>();
  for (const row of rows) {
    rowsById.set(normalizeIdValue(row._id), row);
  }
  return [...rowsById.values()];
}

export async function listCommunityEventExpansionCandidates(params: {
  ctx: any;
  communityId: any;
  startMs: number;
  endMs: number;
  includeCancelled: boolean;
  overlap?: boolean;
}): Promise<CommunityEventLike[]> {
  if (params.startMs > params.endMs) return [];

  const rows: CommunityEventLike[] = [];
  for (const status of listStatusesForEventQuery(params.includeCancelled)) {
    const windowRows = (await params.ctx.db
      .query("communityEvents" as any)
      .withIndex("by_community_status_startsAt", (q: any) =>
        q
          .eq("communityId", params.communityId)
          .eq("status", status)
          .gte("startsAt", params.startMs - (params.overlap ? DEFAULT_COMMUNITY_EVENT_DURATION_MS : 0))
          .lte("startsAt", params.endMs),
      )
      .take(MAX_EVENT_WINDOW_CANDIDATES_PER_STATUS + (params.overlap ? 1 : 0))) as CommunityEventLike[];
    if (params.overlap && windowRows.length > MAX_EVENT_WINDOW_CANDIDATES_PER_STATUS) {
      throw new Error("Too many events in this range. Select a narrower range.");
    }
    rows.push(...windowRows);

    if (params.overlap) {
      const carryOver = await params.ctx.db.query("communityEvents")
        .withIndex("by_community_status_endsAt", (q: any) => q
          .eq("communityId", params.communityId).eq("status", status).gt("endsAt", params.startMs))
        .take(MAX_EVENT_WINDOW_CANDIDATES_PER_STATUS + 1) as CommunityEventLike[];
      if (carryOver.length > MAX_EVENT_WINDOW_CANDIDATES_PER_STATUS) {
        throw new Error("Event coverage exceeds the display limit. Contact the community team.");
      }
      rows.push(...carryOver.filter((row) => row.startsAt < params.startMs));
    }

    for (const frequency of COMMUNITY_EVENT_RECURRING_FREQUENCIES) {
      const recurringRows = (await params.ctx.db
        .query("communityEvents" as any)
        .withIndex("by_community_status_recurrenceFrequency_startsAt", (q: any) =>
          q
            .eq("communityId", params.communityId)
            .eq("status", status)
            .eq("recurrenceFrequency", frequency)
            .lte("startsAt", params.endMs),
        )
        .order("desc")
        .take(MAX_RECURRING_EVENT_CANDIDATES_PER_STATUS_FREQUENCY + (params.overlap ? 1 : 0))) as CommunityEventLike[];
      if (params.overlap && recurringRows.length > MAX_RECURRING_EVENT_CANDIDATES_PER_STATUS_FREQUENCY) {
        throw new Error("Recurring event coverage exceeds the display limit. Contact the community team.");
      }
      rows.push(...recurringRows);
    }
  }

  return dedupeCommunityEventRows(rows);
}

export const listCommunityEventsForSemanticRepositoryInternal = internalQuery({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    cursor: v.optional(v.string()),
    limit: v.number(),
    // The community's own guide is reading (see eventViewer).
    guide: v.optional(v.object({ podRoomId: v.optional(v.string()) })),
  },
  handler: async (ctx, args) => {
    await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    const requestedLimit = Math.floor(Number(args.limit));
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(2, Math.min(50, requestedLimit))
      : 20;
    const cursorStartMs = args.cursor ? Number(args.cursor) : Date.now();
    if (!Number.isSafeInteger(cursorStartMs) || cursorStartMs < 0) {
      throw new Error("community_event_list_cursor_invalid");
    }
    const rows = await visibleEvents(await listCommunityEventExpansionCandidates({
      ctx,
      communityId: args.communityId,
      startMs: cursorStartMs,
      endMs: Number.MAX_SAFE_INTEGER,
      includeCancelled: false,
    }), eventViewer(ctx, args.communityId, args.userId, args.guide));
    const expanded = expandCommunityEventRows({
      rows,
      startMs: cursorStartMs,
      endMs: Number.MAX_SAFE_INTEGER,
      includeCancelled: false,
      limit: limit + 1,
    });
    const events = expanded.slice(0, limit);
    const hasMore = expanded.length > limit;
    const lastStartsAt = events.length
      ? Date.parse(String(events[events.length - 1]?.starts_at ?? ""))
      : Number.NaN;
    return {
      events,
      truncated: hasMore,
      next_cursor:
        hasMore && Number.isSafeInteger(lastStartsAt)
          ? String(lastStartsAt + 1)
          : null,
    };
  },
});

export const readCommunityEventForSemanticRepositoryInternal = internalQuery({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    guide: v.optional(v.object({ podRoomId: v.optional(v.string()) })),
  },
  handler: async (ctx, args) => {
    await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const row = eventId
      ? ((await ctx.db.get(eventId)) as CommunityEventLike | null)
      : null;
    if (
      !row ||
      normalizeIdValue(row.communityId) !== normalizeIdValue(args.communityId) ||
      !(await eventViewer(ctx, args.communityId, args.userId, args.guide)(row))
    ) {
      throw new Error("community_event_not_found");
    }
    const occurrenceStarts = getCommunityEventOccurrenceStartsInRange({
      startsAt: row.startsAt,
      rangeStart: args.occurrenceStartsAt,
      rangeEnd: args.occurrenceStartsAt,
      frequency: normalizeCommunityEventRecurrenceFrequency(
        row.recurrenceFrequency,
      ),
      interval: normalizeCommunityEventRecurrenceInterval(
        row.recurrenceInterval,
      ),
      recurrenceUntil:
        typeof row.recurrenceUntil === "number" ? row.recurrenceUntil : null,
      timeZone: row.timezone,
      limit: 1,
    });
    if (!occurrenceStarts.includes(args.occurrenceStartsAt)) {
      throw new Error("community_event_occurrence_not_found");
    }
    const callRecap = await readCallRecapForOccurrence(
      ctx,
      row,
      args.occurrenceStartsAt,
    );
    return {
      ...mapCommunityEventRow(row, args.occurrenceStartsAt),
      ...(callRecap ? { call_recap: callRecap } : {}),
    };
  },
});

export const listCommunityEvents = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    startIso: v.optional(v.union(v.string(), v.null())),
    endIso: v.optional(v.union(v.string(), v.null())),
    includeCancelled: v.optional(v.boolean()),
    overlap: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId,
    });

    const startMs = parseIsoMs(args.startIso) ?? 0;
    const endMs = parseIsoMs(args.endIso) ?? Number.MAX_SAFE_INTEGER;
    const limit = Math.max(1, Math.min(1000, Math.floor(args.limit ?? 200)));
    const includeCancelled = Boolean(args.includeCancelled);
    const overlap = args.overlap === true;
    if (overlap && (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || endMs - startMs > 62 * 86400000)) {
      throw new Error("Event display range must be between one instant and 62 days.");
    }

    const rows = await visibleEvents(await listCommunityEventExpansionCandidates({
      ctx,
      communityId: args.communityId,
      startMs,
      endMs,
      includeCancelled,
      overlap,
    }), eventViewer(ctx, args.communityId, userId));

    // A pod's calls carry the pod's name, for the people who may see them.
    const podNames = new Map<string, { name: string; slug: string }>();
    for (const row of rows) {
      if (!row.podChannelId) continue;
      const key = String(row.podChannelId);
      if (!podNames.has(key)) {
        const channel = await ctx.db.get(row.podChannelId) as any;
        podNames.set(key, { name: String(channel?.name ?? ""), slug: String(channel?.slug ?? "") });
      }
      row.podName = podNames.get(key)?.name;
      row.podSlug = podNames.get(key)?.slug;
    }

    return expandCommunityEventRows({ rows, startMs, endMs, includeCancelled, limit, overlap });
  },
});

export const saveCommunityEvent = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    eventId: v.optional(v.union(v.string(), v.null())),
    payload: v.any(),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    return await saveCommunityEventCore(ctx, userId, args);
  },
});

// Saving an event: the app's own form and an AI acting for a builder
// (applyEventOperationForTrustedUserInternal) share this.
async function saveCommunityEventCore(ctx: any, userId: any, args: { eventId?: string | null; payload: unknown }) {
  {
    const payload =
      args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
        ? (args.payload as Record<string, unknown>)
        : {};
    const eventId = String(args.eventId ?? "").trim();
    const nowMs = Date.now();

    if (eventId) {
      const normalizedEventId = ctx.db.normalizeId("communityEvents", eventId);
      const existing = normalizedEventId
        ? ((await ctx.db.get(normalizedEventId)) as CommunityEventLike | null)
        : null;
      if (!existing) throw new Error("community_event_not_found");
      await requireEventManager(ctx, existing, userId);
      const title = normalizeName(
        Object.prototype.hasOwnProperty.call(payload, "title") ? payload.title : existing.title,
      );
      const startsAt = Object.prototype.hasOwnProperty.call(payload, "starts_at")
        ? requireIsoMs(payload.starts_at, "community_event_starts_at_invalid")
        : existing.startsAt;
      const endsAt = Object.prototype.hasOwnProperty.call(payload, "ends_at")
        ? parseOptionalIsoMs(payload.ends_at, "community_event_ends_at_invalid")
        : existing.endsAt;
      const recurrenceFrequency = normalizeCommunityEventRecurrenceFrequency(
        Object.prototype.hasOwnProperty.call(payload, "recurrence_frequency")
          ? payload.recurrence_frequency
          : existing.recurrenceFrequency,
      );
      const recurrenceUntil = Object.prototype.hasOwnProperty.call(payload, "recurrence_until")
        ? parseOptionalIsoMs(payload.recurrence_until, "community_event_recurrence_until_invalid")
        : existing.recurrenceUntil;
      if (typeof endsAt === "number" && endsAt <= startsAt) {
        throw new Error("community_event_ends_at_invalid");
      }
      if (recurrenceFrequency !== "none" && typeof recurrenceUntil === "number" && recurrenceUntil < startsAt) {
        throw new Error("community_event_recurrence_until_invalid");
      }
      const requestedCallRoomProvider = Object.prototype.hasOwnProperty.call(payload, "call_room_provider")
        ? normalizeCallRoomProvider(payload.call_room_provider)
        : normalizeCallRoomProvider(existing.callRoomProvider);
      const hasExplicitLocationType = Object.prototype.hasOwnProperty.call(payload, "location_type");
      const nextLocationType =
        !hasExplicitLocationType && requestedCallRoomProvider === "polynet"
          ? "online"
          : normalizeLocationType(hasExplicitLocationType ? payload.location_type : existing.locationType);
      const nextCallRoomProvider =
        nextLocationType === "online" ? requestedCallRoomProvider : "external";
      if (nextCallRoomProvider === "polynet") {
        const admission = await resolveCommunityInferenceFundingAdmission(ctx, existing.communityId, nowMs);
        if (!admission.ok) {
          throw new Error("call_room_plan_required");
        }
      }
      const nextCallRecordingEnabled = Object.prototype.hasOwnProperty.call(payload, "call_recording_enabled")
        ? Boolean(payload.call_recording_enabled)
        : existing.callRecordingEnabled;
      const nextCallVisibility = Object.prototype.hasOwnProperty.call(payload, "call_visibility")
        ? normalizeCallVisibility(payload.call_visibility)
        : existing.callVisibility;
      await ctx.db.patch(existing._id as any, {
        title,
        descriptionMd: normalizeOptionalText(
          Object.prototype.hasOwnProperty.call(payload, "description_md")
            ? payload.description_md
            : existing.descriptionMd,
          10_000,
        ),
        startsAt,
        endsAt: endsAt ?? undefined,
        timezone: Object.prototype.hasOwnProperty.call(payload, "timezone")
          ? requireCommunityEventTimeZone(payload.timezone)
          : normalizeCommunityEventTimeZone(existing.timezone),
        locationType: nextLocationType,
        locationLabel:
          nextCallRoomProvider === "polynet"
            ? "Polynet Room"
            : normalizeOptionalText(
                Object.prototype.hasOwnProperty.call(payload, "location_label")
                  ? payload.location_label
                  : existing.locationLabel,
                500,
              ),
        url:
          nextCallRoomProvider === "polynet"
            ? undefined
            : normalizeOptionalUrl(
                Object.prototype.hasOwnProperty.call(payload, "url") ? payload.url : existing.url,
              ),
        callRoomProvider: nextCallRoomProvider === "polynet" ? "polynet" : undefined,
        callRecordingEnabled:
          nextCallRoomProvider === "polynet" && typeof nextCallRecordingEnabled === "boolean"
            ? nextCallRecordingEnabled
            : undefined,
        callVisibility:
          nextCallRoomProvider === "polynet" && nextCallVisibility
            ? nextCallVisibility
            : undefined,
        // A pod's call is never public.
        visibility: existing.podChannelId ? "members" as const : normalizeVisibility(
          Object.prototype.hasOwnProperty.call(payload, "visibility") ? payload.visibility : existing.visibility,
        ),
        status: normalizeStatus(
          Object.prototype.hasOwnProperty.call(payload, "status") ? payload.status : existing.status,
        ),
        recurrenceFrequency,
        recurrenceInterval:
          recurrenceFrequency === "none"
            ? 1
            : normalizeCommunityEventRecurrenceInterval(
                Object.prototype.hasOwnProperty.call(payload, "recurrence_interval")
                  ? payload.recurrence_interval
                  : existing.recurrenceInterval,
              ),
        recurrenceUntil: recurrenceFrequency === "none" ? undefined : recurrenceUntil ?? undefined,
        updatedAt: nowMs,
      });
      const updated = (await ctx.db.get(existing._id as any)) as CommunityEventLike | null;
      if (!updated) throw new Error("community_event_not_found");
      await recordCommunityChange(ctx, {
        communityId: existing.communityId,
        kind: "event.changed",
        objectType: "event",
        objectId: String(existing._id),
        ...(updated.podChannelId ? { channelId: updated.podChannelId } : {}),
        audience: updated.podChannelId ? "channel" : "community",
        at: nowMs,
      });
      return mapCommunityEventRow(updated);
    }

    const rawCommunityId = String(payload.community_id ?? "").trim();
    if (!rawCommunityId) throw new Error("community_id_required");
    const communityId = ctx.db.normalizeId("communities", rawCommunityId);
    if (!communityId) throw new Error("community_not_found");
    // A pod's call (pod_channel_id): its hosts may schedule it; anything else
    // is the builder's.
    const podChannelId = payload.pod_channel_id ? ctx.db.normalizeId("communityChannels", String(payload.pod_channel_id)) : null;
    if (payload.pod_channel_id && !podChannelId) throw new Error("community_pod_not_found");
    let community: { _id: any };
    if (podChannelId) {
      await requireCommunityChatAccess({ ctx, communityId, userId });
      await requirePodEventManager(ctx, communityId, podChannelId, userId);
      community = { _id: communityId };
    } else {
      ({ community } = await requireCommunityManager({ ctx, communityId, userId }));
    }
    const title = normalizeName(payload.title);
    const startsAt = requireIsoMs(payload.starts_at, "community_event_starts_at_invalid");
    const endsAt = parseOptionalIsoMs(payload.ends_at, "community_event_ends_at_invalid");
    const recurrenceFrequency = normalizeCommunityEventRecurrenceFrequency(payload.recurrence_frequency);
    const recurrenceUntil = parseOptionalIsoMs(payload.recurrence_until, "community_event_recurrence_until_invalid");
    if (typeof endsAt === "number" && endsAt <= startsAt) {
      throw new Error("community_event_ends_at_invalid");
    }
    if (recurrenceFrequency !== "none" && typeof recurrenceUntil === "number" && recurrenceUntil < startsAt) {
      throw new Error("community_event_recurrence_until_invalid");
    }
    const requestedCallRoomProvider = normalizeCallRoomProvider(payload.call_room_provider);
    const locationType =
      requestedCallRoomProvider === "polynet" ? "online" : normalizeLocationType(payload.location_type);
    const callRoomProvider = locationType === "online" ? requestedCallRoomProvider : "external";
    if (callRoomProvider === "polynet") {
      const admission = await resolveCommunityInferenceFundingAdmission(ctx, community._id, nowMs);
      if (!admission.ok) {
        throw new Error("call_room_plan_required");
      }
    }
    const callRecordingEnabled =
      callRoomProvider === "polynet" && Object.prototype.hasOwnProperty.call(payload, "call_recording_enabled")
        ? Boolean(payload.call_recording_enabled)
        : undefined;
    const callVisibility =
      callRoomProvider === "polynet" && Object.prototype.hasOwnProperty.call(payload, "call_visibility")
        ? normalizeCallVisibility(payload.call_visibility)
        : undefined;

    const id = await ctx.db.insert("communityEvents" as any, {
      communityId: community._id,
      createdByUserId: userId,
      title,
      descriptionMd: normalizeOptionalText(payload.description_md, 10_000),
      startsAt,
      endsAt: endsAt ?? undefined,
      timezone: requireCommunityEventTimeZone(payload.timezone),
      locationType,
      locationLabel:
        callRoomProvider === "polynet"
          ? "Polynet Room"
          : normalizeOptionalText(payload.location_label, 500),
      url: callRoomProvider === "polynet" ? undefined : normalizeOptionalUrl(payload.url),
      ...(callRoomProvider === "polynet" ? { callRoomProvider: "polynet" as const } : {}),
      ...(typeof callRecordingEnabled === "boolean" ? { callRecordingEnabled } : {}),
      ...(callVisibility ? { callVisibility } : {}),
      visibility: podChannelId ? "members" : normalizeVisibility(payload.visibility),
      ...(podChannelId ? { podChannelId } : {}),
      status: "live",
      recurrenceFrequency,
      recurrenceInterval: recurrenceFrequency === "none" ? 1 : normalizeCommunityEventRecurrenceInterval(payload.recurrence_interval),
      recurrenceUntil: recurrenceFrequency === "none" ? undefined : recurrenceUntil ?? undefined,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const created = (await ctx.db.get(id as any)) as CommunityEventLike | null;
    if (!created) throw new Error("community_event_create_failed");
    await recordCommunityChange(ctx, {
      communityId: community._id,
      kind: "event.changed",
      objectType: "event",
      objectId: String(id),
      ...(podChannelId ? { channelId: podChannelId } : {}),
      audience: podChannelId ? "channel" : "community",
      at: nowMs,
    });
    return mapCommunityEventRow(created);
  }
}

// What an AI may set on an event; everything else about it is the app's.
export const EVENT_OPERATION_FIELDS = ["title", "description_md", "starts_at", "ends_at", "timezone", "location_type", "location_label", "url",
  "call_room_provider", "call_recording_enabled", "call_visibility",
  "recurrence_frequency", "recurrence_interval", "recurrence_until"] as const;

async function cancelCommunityEventCore(
  ctx: any,
  args: {
    event: CommunityEventLike;
    userId: any;
    scope?: "occurrence" | "series";
    occurrenceStartsAtIso?: string | null;
    note?: string | null;
    nowMs?: number;
  },
) {
  const nowMs = args.nowMs ?? Date.now();
  const event = args.event;
  const frequency = normalizeCommunityEventRecurrenceFrequency(event.recurrenceFrequency);
  const isRecurring = frequency !== "none";
  const normalizedNote = normalizeOptionalText(args.note, 500);
  const hasOccurrenceArg =
    typeof args.occurrenceStartsAtIso === "string" && args.occurrenceStartsAtIso.trim().length > 0;
  const requestedScope: "occurrence" | "series" =
    args.scope ?? (hasOccurrenceArg && isRecurring ? "occurrence" : "series");
  const effectiveScope: "occurrence" | "series" =
    requestedScope === "occurrence" && isRecurring && !event.podChannelId
      ? "occurrence"
      : "series";

  if (effectiveScope === "occurrence") {
    const occurrenceStartsAt = requireIsoMs(
      args.occurrenceStartsAtIso,
      "community_event_occurrence_invalid",
    );
    const matches = getCommunityEventOccurrenceStartsInRange({
      startsAt: event.startsAt,
      rangeStart: occurrenceStartsAt,
      rangeEnd: occurrenceStartsAt,
      frequency,
      interval: normalizeCommunityEventRecurrenceInterval(event.recurrenceInterval),
      recurrenceUntil: typeof event.recurrenceUntil === "number" ? event.recurrenceUntil : null,
      timeZone: event.timezone,
      limit: 1,
    });
    if (!matches.includes(occurrenceStartsAt)) {
      throw new Error("community_event_occurrence_not_found");
    }
    if (event.status === "cancelled" || findCancelledOccurrence(event, occurrenceStartsAt)) {
      return {
        ok: true,
        alreadyCancelled: true,
        event: mapCommunityEventRow(event, occurrenceStartsAt),
      };
    }
    const nextEntry: CancelledOccurrenceEntry = {
      startsAt: occurrenceStartsAt,
      cancelledAt: nowMs,
      cancelledByUserId: args.userId,
      ...(normalizedNote ? { note: normalizedNote } : {}),
    };
    const nextOccurrences = pruneCancelledOccurrences(
      [...(event.cancelledOccurrences ?? []), nextEntry],
      nowMs,
    );
    await ctx.db.patch(event._id as any, {
      cancelledOccurrences: nextOccurrences,
      updatedAt: nowMs,
    });
    const durationMs =
      typeof event.endsAt === "number"
        ? Math.max(0, event.endsAt - event.startsAt)
        : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
    const occurrenceEndsAt = occurrenceStartsAt + durationMs;
    if (!event.podChannelId && occurrenceEndsAt > nowMs) {
      await ctx.scheduler.runAfter(
        0,
        (internal as any).eventReminders.enqueueEventCancellationEmailsInternal,
        {
          eventId: event._id,
          scope: "occurrence",
          occurrenceStartsAt,
          occurrenceEndsAt,
          cancelledAt: nowMs,
          ...(normalizedNote ? { note: normalizedNote } : {}),
          nowMs,
        },
      );
    }
    return {
      ok: true,
      alreadyCancelled: false,
      event: mapCommunityEventRow(
        { ...event, cancelledOccurrences: nextOccurrences, updatedAt: nowMs },
        occurrenceStartsAt,
      ),
    };
  }

  if (event.status === "cancelled") {
    return {
      ok: true,
      alreadyCancelled: true,
      event: mapCommunityEventRow(event),
    };
  }
  const durationMs =
    typeof event.endsAt === "number"
      ? Math.max(0, event.endsAt - event.startsAt)
      : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
  const emailStartsAt = !event.podChannelId
    ? findNextLiveOccurrenceStartsAt(event, nowMs, { includeOngoing: true })
    : null;
  const emailEndsAt = emailStartsAt !== null ? emailStartsAt + durationMs : null;
  await ctx.db.patch(event._id as any, {
    status: "cancelled",
    cancellationNote: normalizedNote,
    cancelledAt: nowMs,
    updatedAt: nowMs,
  });
  await recordCommunityChange(ctx, {
    communityId: event.communityId,
    kind: "event.changed",
    objectType: "event",
    objectId: String(event._id),
    ...(event.podChannelId ? { channelId: event.podChannelId } : {}),
    audience: event.podChannelId ? "channel" : "community",
    at: nowMs,
  });
  if (!event.podChannelId && typeof emailStartsAt === "number" && typeof emailEndsAt === "number" && emailEndsAt > nowMs) {
    await ctx.scheduler.runAfter(
      0,
      (internal as any).eventReminders.enqueueEventCancellationEmailsInternal,
      {
        eventId: event._id,
        scope: "series",
        occurrenceStartsAt: emailStartsAt,
        occurrenceEndsAt: emailEndsAt,
        cancelledAt: nowMs,
        ...(normalizedNote ? { note: normalizedNote } : {}),
        nowMs,
      },
    );
  }
  return {
    ok: true,
    alreadyCancelled: false,
    event: mapCommunityEventRow({
      ...event,
      status: "cancelled",
      cancellationNote: normalizedNote,
      cancelledAt: nowMs,
      updatedAt: nowMs,
    }),
  };
}

export const describeEventCancellationTargetInternal = internalQuery({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    eventId: v.string(),
    scope: v.optional(v.union(v.literal("occurrence"), v.literal("series"))),
    occurrenceStartsAtIso: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const nowMs = args.nowMs ?? Date.now();
    const normalizedId = ctx.db.normalizeId("communityEvents", String(args.eventId ?? "").trim());
    const event = normalizedId ? ((await ctx.db.get(normalizedId)) as CommunityEventLike | null) : null;
    if (!event || normalizeIdValue(event.communityId) !== normalizeIdValue(args.communityId)) {
      return { ok: false as const, code: "community_event_not_found" as const };
    }
    if (event.podChannelId) {
      return { ok: false as const, code: "community_event_pod_call" as const };
    }
    const frequency = normalizeCommunityEventRecurrenceFrequency(event.recurrenceFrequency);
    const isRecurring = frequency !== "none";
    const hasOccurrenceArg =
      typeof args.occurrenceStartsAtIso === "string" && args.occurrenceStartsAtIso.trim().length > 0;
    const requestedScope: "occurrence" | "series" =
      args.scope ?? (hasOccurrenceArg && isRecurring ? "occurrence" : "series");
    const effectiveScope: "occurrence" | "series" =
      requestedScope === "occurrence" && isRecurring ? "occurrence" : "series";
    const durationMs =
      typeof event.endsAt === "number"
        ? Math.max(0, event.endsAt - event.startsAt)
        : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
    const timeZone = normalizeCommunityEventTimeZone(event.timezone);

    if (effectiveScope === "occurrence") {
      if (!hasOccurrenceArg) {
        return { ok: false as const, code: "community_event_occurrence_invalid" as const };
      }
      let occurrenceStartsAt: number;
      try {
        occurrenceStartsAt = requireIsoMs(args.occurrenceStartsAtIso, "community_event_occurrence_invalid");
      } catch {
        return { ok: false as const, code: "community_event_occurrence_invalid" as const };
      }
      const matches = getCommunityEventOccurrenceStartsInRange({
        startsAt: event.startsAt,
        rangeStart: occurrenceStartsAt,
        rangeEnd: occurrenceStartsAt,
        frequency,
        interval: normalizeCommunityEventRecurrenceInterval(event.recurrenceInterval),
        recurrenceUntil: typeof event.recurrenceUntil === "number" ? event.recurrenceUntil : null,
        timeZone,
        limit: 1,
      });
      if (!matches.includes(occurrenceStartsAt)) {
        return { ok: false as const, code: "community_event_occurrence_not_found" as const };
      }
      const alreadyCancelled = event.status === "cancelled" || Boolean(findCancelledOccurrence(event, occurrenceStartsAt));
      return {
        ok: true as const,
        title: event.title,
        isRecurring,
        effectiveScope,
        whenLabel: formatCommunityEventZonedDateTime(occurrenceStartsAt, timeZone),
        willEmail: occurrenceStartsAt + durationMs > nowMs,
        alreadyCancelled,
      };
    }

    const alreadyCancelled = event.status === "cancelled";
    const nextStartsAt = alreadyCancelled
      ? null
      : findNextLiveOccurrenceStartsAt(event, nowMs, { includeOngoing: true });
    return {
      ok: true as const,
      title: event.title,
      isRecurring,
      effectiveScope,
      whenLabel: nextStartsAt !== null ? formatCommunityEventZonedDateTime(nextStartsAt, timeZone) : null,
      willEmail: nextStartsAt !== null && nextStartsAt + durationMs > nowMs,
      alreadyCancelled,
    };
  },
});

// Events through an AI acting for a builder (their own AI, or the guide in
// their private talk). A pod can be chosen only at creation. Changing
// or cancelling its call still happens inside the pod.
export const applyEventOperationForTrustedUserInternal = internalMutation({
  args: { userId: v.id("users"), communityId: v.id("communities"), operation: v.string(), input: v.any() },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const input = (args.input ?? {}) as Record<string, unknown>;
    const fields = Object.fromEntries(EVENT_OPERATION_FIELDS.filter((key) => key in input).map((key) => [key, input[key]]));
    if ("pod" in input) {
      if (args.operation !== "community.event.create" || typeof input.pod !== "string" || !input.pod.trim()) {
        throw new Error("community_pod_not_found");
      }
      // Never treat an unresolved audience as a community-wide event.
      const actor = await resolveCommunityChannelActor({ ctx, communityId: args.communityId, userId: args.userId });
      const room = await resolveAuthorizedCommunityChannel({
        ctx, communityId: args.communityId, channelSlug: input.pod, actor, capability: "canManage",
      }).catch(() => null);
      if (!room || room.slug !== input.pod || room.accessMode !== "restricted" || room.status !== "active") {
        throw new Error("community_pod_not_found");
      }
      const pod = await ctx.db.query("communityPods").withIndex("by_community_channel", (q) =>
        q.eq("communityId", args.communityId).eq("channelId", room._id)).unique();
      if (!pod) throw new Error("community_pod_not_found");
      const event = await saveCommunityEventCore(ctx, args.userId, {
        payload: {
          ...fields, community_id: args.communityId, pod_channel_id: room._id,
          call_recording_enabled: fields.call_recording_enabled === true,
          call_visibility: fields.call_visibility === "members" ? "members" : "hosts_only",
        },
      });
      return { event: { ...event, pod_slug: room.slug, pod_name: room.name } };
    }
    if (args.operation === "community.event.create") {
      return { event: await saveCommunityEventCore(ctx, args.userId, { payload: { ...fields, community_id: args.communityId } }) };
    }
    const eventId = ctx.db.normalizeId("communityEvents", String(input.event ?? "").trim());
    const existing = eventId ? (await ctx.db.get(eventId)) as CommunityEventLike | null : null;
    if (!existing || normalizeIdValue(existing.communityId) !== normalizeIdValue(args.communityId)) throw new Error("community_event_not_found");
    if (existing.podChannelId) throw new Error("community_event_pod_call");
    if (args.operation === "community.event.update") {
      return { event: await saveCommunityEventCore(ctx, args.userId, { eventId: String(existing._id), payload: fields }) };
    }
    if (args.operation === "community.event.cancel") {
      const result = await cancelCommunityEventCore(ctx, {
        event: existing,
        userId: args.userId,
        scope:
          input.scope === "occurrence" || input.scope === "series"
            ? input.scope
            : undefined,
        occurrenceStartsAtIso:
          typeof input.occurrence_starts_at === "string" ? input.occurrence_starts_at : undefined,
        note: typeof input.note === "string" ? input.note : undefined,
      });
      return { event: result.event };
    }
    throw new Error("operation_not_found");
  },
});

export const cancelCommunityEvent = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    eventId: v.string(),
    scope: v.optional(v.union(v.literal("occurrence"), v.literal("series"))),
    occurrenceStartsAtIso: v.optional(v.string()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const normalizedEventId = ctx.db.normalizeId("communityEvents", String(args.eventId ?? "").trim());
    const event = normalizedEventId
      ? ((await ctx.db.get(normalizedEventId)) as CommunityEventLike | null)
      : null;
    if (!event) return { ok: true };
    await requireEventManager(ctx, event, userId);
    const result = await cancelCommunityEventCore(ctx, {
      event,
      userId,
      scope: args.scope,
      occurrenceStartsAtIso: args.occurrenceStartsAtIso,
      note: args.note,
    });
    return { ok: true, alreadyCancelled: result.alreadyCancelled };
  },
});

export const restoreCommunityEvent = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    eventId: v.string(),
    occurrenceStartsAtIso: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const normalizedEventId = ctx.db.normalizeId("communityEvents", String(args.eventId ?? "").trim());
    const event = normalizedEventId
      ? ((await ctx.db.get(normalizedEventId)) as CommunityEventLike | null)
      : null;
    if (!event) throw new Error("community_event_not_found");
    await requireEventManager(ctx, event, userId);
    const nowMs = Date.now();
    const hasOccurrenceArg =
      typeof args.occurrenceStartsAtIso === "string" && args.occurrenceStartsAtIso.trim().length > 0;
    if (hasOccurrenceArg && event.status === "live") {
      const occurrenceStartsAt = requireIsoMs(
        args.occurrenceStartsAtIso,
        "community_event_occurrence_invalid",
      );
      const nextOccurrences = (event.cancelledOccurrences ?? []).filter(
        (entry) => entry.startsAt !== occurrenceStartsAt,
      );
      await ctx.db.patch(event._id as any, {
        cancelledOccurrences: nextOccurrences,
        updatedAt: nowMs,
      });
      return { ok: true };
    }
    await ctx.db.patch(event._id as any, {
      status: "live",
      cancellationNote: undefined,
      cancelledAt: undefined,
      updatedAt: nowMs,
    });
    return { ok: true };
  },
});


// A pod's next call (for the pod's own readers, who have already checked the
// viewer may see the pod, or are showing only its rhythm).
export async function nextPodCall(ctx: any, channelId: any, nowMs: number) {
  const pod = (q: any) => q.eq("podChannelId", channelId).eq("status", "live");
  // Calls that start from now on, soonest first.
  const upcoming = (await ctx.db.query("communityEvents")
    .withIndex("by_pod_status_startsAt", (q: any) => pod(q).gte("startsAt", nowMs)).take(20)) as CommunityEventLike[];
  // Series that began earlier and may still repeat (most recent first). Calls
  // long past are skipped by date, so they can't crowd out the next one.
  const earlier = (await ctx.db.query("communityEvents")
    .withIndex("by_pod_status_startsAt", (q: any) => pod(q).lt("startsAt", nowMs)).order("desc").take(200)) as CommunityEventLike[];
  const series = earlier.filter((row) => row.recurrenceFrequency && row.recurrenceFrequency !== "none").slice(0, 30);
  return expandCommunityEventRows({ rows: [...upcoming, ...series], startMs: nowMs, endMs: Number.MAX_SAFE_INTEGER, includeCancelled: false, limit: 1 })[0] ?? null;
}
