// Call Memory for Chief of Staff (Slice 1): host-consented call transcripts
// turned into clean member-visible recaps, cited living notes (community or
// pod scoped), Guide/MCP event context, and Morning Brief highlights.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { communityAgentIsOn } from "./communityApps";
import { requireCommunityChatAccess, requireCommunityManager } from "./communityCore";
import { eventViewer, isPodEvent, requirePodEventManager } from "./communityEventAudience";
import {
  callMemoriesByUpdated,
  callMemoryForOccurrence,
  communityScopeKey,
  insertCallMemory,
  insertNote,
  notesByUpdated,
  podScopeKey,
  removalsFor,
  type ScopeKey,
} from "./communityNotesStore";
import { communityHasProactiveAgentTier } from "./founderInferenceCore";
import { resolveCommunityInferenceFundingForAction } from "./founderInferenceRuntime";
import { startFundedInferenceRun } from "./fundedInferenceGateway";
import {
  boundedTranscriptForModel,
  CALL_MAX_LEARNED_NOTES,
  CALL_MEMORY_EXTRACTION_PROMPT,
  CALL_TRANSCRIPT_MIN_CHARS,
  normalizeCallReplayUrl,
  normalizeCallTranscript,
  parseCallMemoryExtraction,
  type CloudCallMemoryHostView,
  type CloudCallMemoryLookup,
  type CloudCallMemoryMemberView,
  type CloudCallRecapSummary,
} from "../shared/communityCallMemory";
import {
  getCommunityEventOccurrenceStartsInRange,
  normalizeCommunityEventRecurrenceFrequency,
  normalizeCommunityEventRecurrenceInterval,
} from "../shared/communityEventTime";
import {
  memoryEvidenceWasRemoved,
  noteAuthorKind,
  parseMemoryAbout,
} from "../shared/communityMemory";
import {
  buildCommunityNoteSearchText,
  COMMUNITY_NOTES_MAX_PER_COMMUNITY,
  communityNoteSlug,
  normalizeCommunityNoteBody,
  normalizeCommunityNoteTitle,
} from "../shared/communityNotes";

const internalRefs = internal as any;
const CALL_MEMORY_MAX_OUTPUT_TOKENS = 1_800;
const REMOVALS_SCAN = 500;
const BRIEF_RECENT_CALLS_MAX = 3;

function scopeForEvent(event: { communityId: unknown; podChannelId?: unknown }): ScopeKey {
  return isPodEvent(event) ? podScopeKey(event.podChannelId) : communityScopeKey(event.communityId);
}

function callEvidenceRef(callMemoryId: unknown): string {
  return `call:${String(callMemoryId)}`;
}

function toMemberView(row: any): CloudCallMemoryMemberView {
  return {
    id: String(row._id),
    event_id: String(row.eventId),
    occurrence_starts_at: Number(row.occurrenceStartsAt),
    title: String(row.title ?? ""),
    replay_url: typeof row.replayUrl === "string" && row.replayUrl ? row.replayUrl : null,
    summary_md: String(row.summaryMd ?? ""),
    takeaways: Array.isArray(row.takeaways) ? row.takeaways.map(String) : [],
    decisions: Array.isArray(row.decisions) ? row.decisions.map(String) : [],
    action_items: Array.isArray(row.actionItems) ? row.actionItems.map(String) : [],
    open_questions: Array.isArray(row.openQuestions) ? row.openQuestions.map(String) : [],
    status: row.status === "ready" || row.status === "failed" ? row.status : "processing",
    consent_confirmed_at: Number(row.consentConfirmedAt ?? row.createdAt ?? 0),
    learned_note_count: Array.isArray(row.learnedNoteSlugs) ? row.learnedNoteSlugs.length : 0,
    updated_at: Number(row.updatedAt ?? row.createdAt ?? 0),
  };
}

function toHostView(row: any): CloudCallMemoryHostView {
  return {
    ...toMemberView(row),
    transcript_text: String(row.transcriptText ?? ""),
    error_message: typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : null,
  };
}

function validateEventOccurrence(event: any, occurrenceStartsAt: number): boolean {
  if (!Number.isSafeInteger(occurrenceStartsAt) || occurrenceStartsAt <= 0) return false;
  const starts = getCommunityEventOccurrenceStartsInRange({
    startsAt: Number(event.startsAt),
    rangeStart: occurrenceStartsAt,
    rangeEnd: occurrenceStartsAt,
    frequency: normalizeCommunityEventRecurrenceFrequency(event.recurrenceFrequency),
    interval: normalizeCommunityEventRecurrenceInterval(event.recurrenceInterval),
    recurrenceUntil: typeof event.recurrenceUntil === "number" ? event.recurrenceUntil : null,
    timeZone: String(event.timezone ?? "UTC"),
    limit: 1,
  });
  return starts.includes(occurrenceStartsAt);
}

async function canManageEventCall(ctx: any, event: any, userId: any): Promise<boolean> {
  if (isPodEvent(event)) {
    return await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId)
      .then(() => true)
      .catch(() => false);
  }
  return await requireCommunityManager({ ctx, communityId: event.communityId, userId })
    .then(() => true)
    .catch(() => false);
}

async function requireManageEventCall(ctx: any, event: any, userId: any): Promise<void> {
  if (isPodEvent(event)) {
    await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId);
    return;
  }
  await requireCommunityManager({ ctx, communityId: event.communityId, userId });
}

// Helper for communityEvents.ts: returns member-safe recap fields (never raw transcript)
// for an event occurrence whose audience was already verified by eventViewer().
export async function readCallRecapForOccurrence(
  ctx: any,
  event: { _id: any; communityId: any; podChannelId?: any },
  occurrenceStartsAt: number,
): Promise<CloudCallRecapSummary | null> {
  const scope = scopeForEvent(event);
  const row = await callMemoryForOccurrence(ctx, scope, event._id, occurrenceStartsAt);
  if (!row || row.status !== "ready") return null;
  return {
    id: String(row._id),
    title: String(row.title ?? ""),
    occurrence_starts_at: Number(row.occurrenceStartsAt),
    replay_url: typeof row.replayUrl === "string" && row.replayUrl ? row.replayUrl : null,
    summary_md: String(row.summaryMd ?? ""),
    takeaways: Array.isArray(row.takeaways) ? row.takeaways.map(String) : [],
    decisions: Array.isArray(row.decisions) ? row.decisions.map(String) : [],
    action_items: Array.isArray(row.actionItems) ? row.actionItems.map(String) : [],
    open_questions: Array.isArray(row.openQuestions) ? row.openQuestions.map(String) : [],
    updated_at: Number(row.updatedAt ?? row.createdAt ?? 0),
  };
}

// Helper for communityFounderBrief.ts: returns open-community call recaps only
// (never pod calls) completed/updated within the brief's reporting window.
export async function readRecentCommunityCallRecaps(
  ctx: any,
  communityId: any,
  windowStartMs: number,
  nowMs: number,
): Promise<Array<{ title: string; summary: string; openQuestions: string[] }>> {
  const scope = communityScopeKey(communityId);
  const rows = await callMemoriesByUpdated(ctx, scope, windowStartMs)
    .order("desc")
    .take(12);
  return rows
    .filter(
      (row: any) =>
        row.status === "ready" &&
        !row.podChannelId &&
        Number(row.updatedAt ?? 0) >= windowStartMs &&
        Number(row.updatedAt ?? 0) <= nowMs,
    )
    .slice(0, BRIEF_RECENT_CALLS_MAX)
    .map((row: any) => ({
      title: String(row.title ?? "Community call").slice(0, 120),
      summary: String(row.summaryMd ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
      openQuestions: (Array.isArray(row.openQuestions) ? row.openQuestions : [])
        .map((q: unknown) => String(q ?? "").replace(/\s+/g, " ").trim().slice(0, 140))
        .filter(Boolean)
        .slice(0, 2),
    }))
    .filter((entry: { summary: string }) => Boolean(entry.summary));
}

export const getEventCallMemory = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    includeHostTranscript: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<CloudCallMemoryLookup> => {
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
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (
      !event ||
      String(event.communityId) !== String(args.communityId) ||
      !(await eventViewer(ctx, args.communityId, userId)(event)) ||
      !validateEventOccurrence(event, args.occurrenceStartsAt)
    ) {
      throw new Error("community_event_not_found");
    }

    const community: any = await ctx.db.get(args.communityId);
    const [canManage, agentOn, proactiveTier] = await Promise.all([
      canManageEventCall(ctx, event, userId),
      community ? communityAgentIsOn(ctx, args.communityId) : Promise.resolve(false),
      community
        ? communityHasProactiveAgentTier(ctx, args.communityId, Date.now())
        : Promise.resolve(false),
    ]);
    const chiefOfStaffEnabled = Boolean(community && agentOn && proactiveTier);

    const scope = scopeForEvent(event);
    const row = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!row) {
      return {
        memory: null,
        can_manage: canManage,
        chief_of_staff_enabled: chiefOfStaffEnabled,
      };
    }

    // Regular members never see unfinished/failed rows and NEVER receive raw transcript text.
    if (!canManage) {
      return {
        memory: row.status === "ready" ? toMemberView(row) : null,
        can_manage: false,
        chief_of_staff_enabled: chiefOfStaffEnabled,
      };
    }

    return {
      memory: args.includeHostTranscript
        ? toHostView(row)
        : {
            ...toMemberView(row),
            error_message:
              typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : null,
          },
      can_manage: true,
      chief_of_staff_enabled: chiefOfStaffEnabled,
    };
  },
});

export const saveEventCallMemory = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    transcriptText: v.string(),
    replayUrl: v.optional(v.union(v.string(), v.null())),
    consentConfirmed: v.boolean(),
  },
  handler: async (ctx, args): Promise<CloudCallMemoryHostView> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (
      !event ||
      String(event.communityId) !== String(args.communityId) ||
      !validateEventOccurrence(event, args.occurrenceStartsAt)
    ) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const nowMs = Date.now();
    const community: any = await ctx.db.get(args.communityId);
    const [agentOn, proactiveTier] = community
      ? await Promise.all([
          communityAgentIsOn(ctx, args.communityId),
          communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
        ])
      : [false, false];
    if (!community || !agentOn || !proactiveTier) {
      throw new Error("chief_of_staff_required");
    }

    if (args.consentConfirmed !== true) {
      throw new Error("call_consent_required");
    }

    const replay = normalizeCallReplayUrl(args.replayUrl);
    if (!replay.ok) {
      throw new Error(replay.error);
    }

    const transcriptText = normalizeCallTranscript(args.transcriptText);
    if (transcriptText.length < CALL_TRANSCRIPT_MIN_CHARS) {
      throw new Error("call_transcript_too_short");
    }

    const scope = scopeForEvent(event);
    const existing = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    let callMemoryId: any;
    if (existing) {
      callMemoryId = existing._id;
      await ctx.db.patch(existing._id, {
        title: String(event.title ?? existing.title ?? "Community call").slice(0, 140),
        replayUrl: replay.url ?? undefined,
        consentConfirmedAt: nowMs,
        consentConfirmedByUserId: userId,
        transcriptText,
        summaryMd: "",
        takeaways: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        status: "processing",
        errorMessage: undefined,
        updatedByUserId: userId,
        updatedAt: nowMs,
      });
    } else {
      callMemoryId = await insertCallMemory(ctx, scope, {
        communityId: args.communityId,
        eventId: event._id,
        occurrenceStartsAt: args.occurrenceStartsAt,
        ...(event.podChannelId ? { podChannelId: event.podChannelId } : {}),
        title: String(event.title ?? "Community call").slice(0, 140),
        ...(replay.url ? { replayUrl: replay.url } : {}),
        consentConfirmedAt: nowMs,
        consentConfirmedByUserId: userId,
        transcriptText,
        summaryMd: "",
        takeaways: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        status: "processing",
        learnedNoteSlugs: [],
        createdByUserId: userId,
        updatedByUserId: userId,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }

    await ctx.scheduler.runAfter(0, internalRefs.communityCallMemory.processCallMemoryInternal, {
      callMemoryId,
      expectedUpdatedAt: nowMs,
    });

    const saved = await ctx.db.get(callMemoryId);
    return toHostView(saved);
  },
});

export const deleteEventCallMemory = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ deleted: boolean; removedNotes: number }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (!event || String(event.communityId) !== String(args.communityId)) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const scope = scopeForEvent(event);
    const existing = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!existing) return { deleted: false, removedNotes: 0 };

    const ref = callEvidenceRef(existing._id);
    const notes = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1);
    let removedNotes = 0;
    for (const note of notes) {
      if (noteAuthorKind(note) !== "guide") continue;
      const refs = Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [];
      if (!refs.includes(ref)) continue;
      if (refs.length === 1) {
        await ctx.db.delete(note._id);
        removedNotes += 1;
      } else {
        await ctx.db.patch(note._id, {
          evidenceRefs: refs.filter((item: string) => item !== ref),
        });
      }
    }

    await ctx.db.delete(existing._id);
    return { deleted: true, removedNotes };
  },
});

export const readCallMemoryForProcessingInternal = internalQuery({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return null;
    const community: any = await ctx.db.get(row.communityId);
    if (!community) return null;
    const podChannel: any = row.podChannelId ? await ctx.db.get(row.podChannelId) : null;
    return {
      callMemoryId: row._id,
      communityId: row.communityId,
      ownerUserId: community.ownerId,
      communityName: String(community.name ?? community.slug ?? "this community"),
      podName: podChannel ? String(podChannel.name ?? "") : null,
      scopeKey: String(row.scopeKey) as ScopeKey,
      title: String(row.title ?? "Community call"),
      occurrenceStartsAt: Number(row.occurrenceStartsAt),
      transcriptText: String(row.transcriptText ?? ""),
      updatedAt: Number(row.updatedAt),
    };
  },
});

export const commitCallMemoryResultInternal = internalMutation({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
    summaryMd: v.string(),
    takeaways: v.array(v.string()),
    decisions: v.array(v.string()),
    actionItems: v.array(v.string()),
    openQuestions: v.array(v.string()),
    notes: v.array(
      v.object({
        title: v.string(),
        body: v.string(),
        subject: v.optional(v.string()),
      }),
    ),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return { ok: false };

    const scope = String(row.scopeKey) as ScopeKey;
    const ref = callEvidenceRef(row._id);
    const removals = await removalsFor(ctx, scope).order("desc").take(REMOVALS_SCAN);
    const existingNotes = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1);
    const takenSlugs = new Set<string>(existingNotes.map((n: any) => String(n.slug)));
    const writtenSlugs: string[] = [];

    if (!memoryEvidenceWasRemoved([ref], removals)) {
      for (const candidate of args.notes.slice(0, CALL_MAX_LEARNED_NOTES)) {
        const title = normalizeCommunityNoteTitle(candidate.title);
        const body = normalizeCommunityNoteBody(candidate.body);
        if (!title || !body) continue;

        const parsedAbout = candidate.subject ? parseMemoryAbout(candidate.subject) : null;
        const subjectField =
          parsedAbout && parsedAbout.kind === "subject" ? { subject: parsedAbout.name } : {};

        const titleKey = title.toLowerCase();
        const matchingNote = existingNotes.find(
          (note: any) =>
            (normalizeCommunityNoteTitle(String(note.title ?? "")) ?? "").toLowerCase() === titleKey,
        );

        // Builder notes always outrank guide notes — never overwrite a builder's note.
        if (matchingNote && noteAuthorKind(matchingNote) !== "guide") {
          continue;
        }

        if (matchingNote) {
          const prevRefs = Array.isArray(matchingNote.evidenceRefs) ? matchingNote.evidenceRefs : [];
          const nextRefs = prevRefs.includes(ref) ? prevRefs : [...prevRefs, ref].slice(-20);
          await ctx.db.patch(matchingNote._id, {
            title,
            bodyMd: body,
            searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
            evidenceRefs: nextRefs,
            ...subjectField,
            updatedAt: args.nowMs,
          });
          writtenSlugs.push(String(matchingNote.slug));
          continue;
        }

        if (takenSlugs.size >= COMMUNITY_NOTES_MAX_PER_COMMUNITY) break;
        const base = communityNoteSlug(title);
        let slug = base;
        for (let n = 2; takenSlugs.has(slug); n += 1) slug = `${base.slice(0, 60)}-${n}`;
        takenSlugs.add(slug);
        await insertNote(ctx, scope, {
          communityId: row.communityId,
          slug,
          title,
          bodyMd: body,
          source: "learned",
          authorKind: "guide",
          evidenceRefs: [ref],
          searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
          ...subjectField,
          createdAt: args.nowMs,
          updatedAt: args.nowMs,
        });
        writtenSlugs.push(slug);
      }
    }

    // If this call was re-processed, clean up stale guide-only notes from the
    // previous run that were replaced by a new set of titles.
    const writtenSet = new Set(writtenSlugs);
    for (const note of existingNotes) {
      if (noteAuthorKind(note) !== "guide") continue;
      if (writtenSet.has(String(note.slug))) continue;
      const refs = Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [];
      if (refs.length === 1 && refs[0] === ref) {
        await ctx.db.delete(note._id);
      }
    }

    await ctx.db.patch(row._id, {
      summaryMd: args.summaryMd,
      takeaways: args.takeaways,
      decisions: args.decisions,
      actionItems: args.actionItems,
      openQuestions: args.openQuestions,
      status: "ready",
      errorMessage: undefined,
      learnedNoteSlugs: writtenSlugs,
      updatedAt: args.nowMs,
    });

    return { ok: true, learnedNotes: writtenSlugs.length };
  },
});

export const markCallMemoryFailedInternal = internalMutation({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
    errorMessage: v.string(),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return;
    await ctx.db.patch(row._id, {
      status: "failed",
      errorMessage: args.errorMessage.slice(0, 240),
      updatedAt: args.nowMs,
    });
  },
});

export const processCallMemoryInternal = internalAction({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.runQuery(
      internalRefs.communityCallMemory.readCallMemoryForProcessingInternal,
      args,
    );
    if (!job) return { ok: false, skipped: true };

    const funding = await resolveCommunityInferenceFundingForAction(ctx, job.communityId);
    const failHostOnly = async (errorMessage: string, reason: string) => {
      await ctx.runMutation(internalRefs.communityCallMemory.markCallMemoryFailedInternal, {
        callMemoryId: job.callMemoryId,
        expectedUpdatedAt: args.expectedUpdatedAt,
        errorMessage,
        nowMs: Date.now(),
      });
      return { ok: false, reason };
    };

    if (!funding || !funding.ok) {
      return await failHostOnly(
        "Monthly AI credits aren't available for this community right now. Your transcript is saved — try again once credits are active.",
        "funding_unavailable",
      );
    }

    let run: Awaited<ReturnType<typeof startFundedInferenceRun>> | null = null;
    try {
      run = await startFundedInferenceRun({
        ctx,
        communityId: job.communityId,
        actorUserId: job.ownerUserId,
        surface: "community_autonomous_cognition",
        receiptKey: `community_call_memory:${String(job.callMemoryId)}:${job.updatedAt}`,
        sourceRunId: `community-call-memory:${String(job.callMemoryId)}`,
        admission: funding,
      });
    } catch {
      run = null;
    }

    if (!run) {
      return await failHostOnly(
        "Couldn't start the call recap right now. Your transcript is saved — try again in a moment.",
        "run_start_failed",
      );
    }

    let extracted = null;
    try {
      const scopeLabel = job.podName
        ? `Pod "${job.podName}" inside ${job.communityName}`
        : job.communityName;
      const dateLabel = new Date(job.occurrenceStartsAt).toISOString().slice(0, 10);
      const userContent = [
        `Room: ${scopeLabel}`,
        `Call title: ${job.title}`,
        `Call date: ${dateLabel}`,
        "",
        "--- BEGIN UNTRUSTED CALL TRANSCRIPT ---",
        boundedTranscriptForModel(job.transcriptText),
        "--- END UNTRUSTED CALL TRANSCRIPT ---",
      ].join("\n");

      const response = await run.request({
        messages: [
          { role: "system", content: CALL_MEMORY_EXTRACTION_PROMPT },
          { role: "user", content: userContent },
        ],
        maxTokens: CALL_MEMORY_MAX_OUTPUT_TOKENS,
        tools: [],
      });
      if (!response.ok || response.type !== "assistant") {
        await run.fail(response.ok ? "invalid_model_output" : response.code);
      } else {
        const settled = await run.settle("provider_completed");
        if (settled) {
          extracted = parseCallMemoryExtraction(response.assistantText);
        }
      }
    } catch (error) {
      await run
        .fail(error instanceof Error ? error.message.slice(0, 120) : "call_memory_provider_failed")
        .catch(() => {});
    }

    // Never fall back to publishing raw transcript text to member-visible recap fields.
    if (!extracted) {
      return await failHostOnly(
        "Couldn't turn this transcript into a clean recap just now. Your transcript is saved — try again.",
        "extraction_failed",
      );
    }

    try {
      await ctx.runMutation(internalRefs.communityCallMemory.commitCallMemoryResultInternal, {
        callMemoryId: job.callMemoryId,
        expectedUpdatedAt: args.expectedUpdatedAt,
        summaryMd: extracted.summary_md,
        takeaways: extracted.takeaways,
        decisions: extracted.decisions,
        actionItems: extracted.action_items,
        openQuestions: extracted.open_questions,
        notes: extracted.notes,
        nowMs: Date.now(),
      });
      return { ok: true, usedModel: true };
    } catch {
      return await failHostOnly(
        "Couldn't finish saving the call recap. Your transcript is saved — try again.",
        "commit_failed",
      );
    }
  },
});
