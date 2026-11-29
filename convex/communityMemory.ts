// Memory (docs/specs/agent-system-end-state.md): the guide's one checked write
// into a scope's memory (the community's, or one pod's), the review's input,
// what makes a review due, and builders' and pod hosts' undo. The guide writes
// only from a review run; every note cites the posts it came from, and code
// checks each citation against the scope (shared/communityMemory.ts). A
// builder's note is never changed by the guide. Records go through the one
// memory store (communityNotesStore.ts). Nothing here calls a model.
import { v } from "convex/values";
import { communityResourceIsMemberVisiblePage, communityResourceModuleIsMemberLive } from "../shared/communityResourceVisibility";
import {
  communityScopeKey, insertMemoryIndex, insertNote, insertRemoval, insertRevision, insertRun, insertWork,
  memoryIndexFor, noteBySlug, notesByUpdated, parseScopeKey, podScopeKey, removalsFor, revisionsForRun, revisionsForSlug,
  runsOfCommunity, workFor, type ScopeKey,
} from "./communityNotesStore";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { getCommunityChannelCapabilities, resolveCommunityChannelActor } from "./communityChannelAccess";
import { requireCommunityChatAccess, requireCommunityManager } from "./communityCore";
import {
  buildCommunityNoteSearchText,
  communityNoteSlug,
  COMMUNITY_NOTES_MAX_PER_COMMUNITY,
  normalizeCommunityNoteBody,
  normalizeCommunityNoteTitle,
} from "../shared/communityNotes";
import {
  MEMORY_NEW_NOTES_PER_RUN,
  MEMORY_REVIEW_POSTS_MAX,
  MEMORY_REVIEW_POST_CHARS,
  nextMemoryReviewAtMs,
  memoryEvidenceRefusal,
  memoryEvidenceWasRemoved,
  memoryIndexRefusal,
  noteAuthorKind,
  parseMemoryAbout,
  parseMemoryEvidenceRef,
  parseMemoryEvidenceRefs,
  type MemoryEvidenceFacts,
  type MemoryEvidenceRef,
} from "../shared/communityMemory";

const REMOVALS_SCAN = 500;

// A pod's room in this community (its memory's scope), or null.
export async function podRoom(ctx: any, communityId: any, roomId: unknown) {
  const id = roomId ? ctx.db.normalizeId("communityChannels", String(roomId)) : null;
  const channel = id ? await ctx.db.get(id) : null;
  return channel && String(channel.communityId) === String(communityId) && channel.accessMode === "restricted" && channel.status === "active"
    ? channel : null;
}

// The guide works in a pod only where a builder seated it.
export async function guideSeatedInPod(ctx: any, roomId: any): Promise<boolean> {
  const seat = await ctx.db.query("communityChannelParticipants")
    .withIndex("by_channel_principal", (q: any) => q.eq("channelId", roomId).eq("principalKey", "community_agent")).first();
  return seat?.status === "active";
}

// The scope a call names: the community's, or one of its pods'.
async function scopeFor(ctx: any, communityId: any, podRoomId?: unknown): Promise<ScopeKey | null> {
  if (!podRoomId) return communityScopeKey(communityId);
  return (await podRoom(ctx, communityId, podRoomId)) ? podScopeKey(podRoomId) : null;
}
const RUNS_LIST_MAX = 30;

type Refused = { ok: false; code: string };
type Written = { ok: true; slug: string; title: string; change: "added" | "changed" };

// "inScope": readable in this memory's place: a channel open to every
// member, or, for a pod's memory, that pod's own room. Never another pod.
// A read that fetches each record once: a map checks hundreds of posts that
// share a few threads and channels. `reads` counts what reached the database.
export type DocReader = { get: (id: any) => Promise<any>; reads: number };
export function docReader(ctx: any): DocReader {
  const seen = new Map<string, Promise<any>>();
  const reader: DocReader = {
    reads: 0,
    get: (id: any) => {
      const key = String(id);
      if (!seen.has(key)) { reader.reads += 1; seen.set(key, ctx.db.get(id)); }
      return seen.get(key)!;
    },
  };
  return reader;
}

export async function evidenceFacts(ctx: any, communityId: any, ref: MemoryEvidenceRef, scope: ScopeKey, reader?: DocReader): Promise<MemoryEvidenceFacts> {
  const none = { exists: false, communityMatches: false, live: false, byPerson: false, inScope: false, sharedVisibility: false };
  const get = reader ? reader.get : (docId: any) => ctx.db.get(docId);
  if (ref.kind === "call") {
    const id = ctx.db.normalizeId("communityCallMemories", ref.id);
    const row = id ? await get(id) : null;
    if (!row) return none;
    return {
      exists: true,
      communityMatches: String(row.communityId) === String(communityId),
      live: row.status === "ready",
      byPerson: typeof row.consentConfirmedAt === "number" && row.consentConfirmedAt > 0,
      inScope: String(row.scopeKey ?? "") === scope,
      sharedVisibility: true,
    };
  }
  const table = ref.kind === "post" ? "communityInteractionRoots" : "communityInteractionReplies";
  const id = ctx.db.normalizeId(table, ref.id);
  const row = id ? await get(id) : null;
  if (!row) return none;
  let live = row.status === "live";
  if (ref.kind === "reply") {
    const root = await get(row.rootId);
    live = live && root?.status === "live";
  }
  const channel = row.channelId ? await get(row.channelId) : null;
  return {
    exists: true,
    communityMatches: String(row.communityId) === String(communityId),
    live,
    byPerson: row.actorType === "human",
    inScope: Boolean(channel && channel.status === "active" && String(channel.communityId) === String(communityId) && (
      channel.accessMode === "all_members" ||
      (parseScopeKey(scope)?.kind === "pod" && channel.accessMode === "restricted" && podScopeKey(channel._id) === scope))),
    sharedVisibility: row.visibilityScope === "community" || row.visibilityScope === "public",
  };
}

// A run that may still write: open, this community's, and for a pod's memory,
// only while the pod's room is open and the guide still works there (a
// builder taking the guide out stops a review already under way).
export async function openRun(ctx: any, communityId: any, runId: any) {
  const run = await ctx.db.get(runId);
  if (!run || String(run.communityId) !== String(communityId) || run.status !== "running") return null;
  const scope = parseScopeKey((run.scopeKey as string | undefined) ?? "");
  if (scope?.kind === "pod") {
    const room = await podRoom(ctx, communityId, scope.id);
    if (!room || !(await guideSeatedInPod(ctx, room._id))) return null;
  }
  return run;
}

// The scope a review writes into (a community's memory, or a pod's).
function scopeOfRun(run: any): ScopeKey {
  return (run.scopeKey as ScopeKey | undefined) ?? communityScopeKey(run.communityId);
}

async function refuse(ctx: any, run: any, title: string, code: string): Promise<Refused> {
  if (run) await ctx.db.patch(run._id, { refused: [...run.refused, { title: title.slice(0, 120) || "(untitled)", reason: code }].slice(-50) });
  return { ok: false, code };
}

// Starts a review: the community's work row (made once) and the run's record.
export const openMemoryReviewRunInternal = internalMutation({
  args: { communityId: v.id("communities"), windowStart: v.number(), windowEnd: v.number(), nowMs: v.number(),
    // A pod's review: its room. Missing: the community's.
    podRoomId: v.optional(v.string()),
    // The review (by default), or a place's brief.
    kind: v.optional(v.union(v.literal("memory_review"), v.literal("brief"), v.literal("reply_draft"))) },
  handler: async (ctx, args) => {
    const scope = await scopeFor(ctx, args.communityId, args.podRoomId);
    if (!scope) throw new Error("community_pod_not_found");
    const kind = args.kind ?? "memory_review";
    let work = await workFor(ctx, scope, kind);
    if (!work) {
      const workId = await insertWork(ctx, scope, {
        communityId: args.communityId, kind, pending: 0, reviewedThrough: args.windowStart,
        failures: 0, createdAt: args.nowMs, updatedAt: args.nowMs,
      });
      work = await ctx.db.get(workId);
    }
    const runId = await insertRun(ctx, scope, {
      communityId: args.communityId, workId: work!._id, kind, status: "running",
      windowStart: args.windowStart, windowEnd: args.windowEnd, added: [], changed: [], refused: [], createdAt: args.nowMs,
    });
    return { runId, workId: work!._id };
  },
});

// The lessons a note can be filed under: every lesson of a course members can
// take, in the builder's order.
const LESSONS_LISTED_MAX = 200;
const MEMORY_SCAN_CONCURRENCY = 10;
const MEMORY_LOOKUP_CONCURRENCY = 25;
// limits: the review is shown at most 200; the map reads every course whole.
export async function liveLessons(ctx: any, communityId: any, limits: { total: number; perCourse: number } = { total: LESSONS_LISTED_MAX, perCourse: 100 }): Promise<Array<{ id: any; course: string; courseId: any; courseOrder: number; order: number; title: string }>> {
  const modules: any[] = (await ctx.db.query("communityResourceModules")
    .withIndex("by_community_sortOrder", (q: any) => q.eq("communityId", communityId)).take(60))
    .filter((module: any) => communityResourceModuleIsMemberLive(module));
  const lessons: Array<{ id: any; course: string; courseId: any; courseOrder: number; order: number; title: string }> = [];
  for (let start = 0; start < modules.length; start += MEMORY_SCAN_CONCURRENCY) {
    const chunk = modules.slice(start, start + MEMORY_SCAN_CONCURRENCY);
    const rowsByModule = await Promise.all(
      chunk.map((module) =>
        ctx.db.query("communityResources")
          .withIndex("by_community_module_sortOrder", (q: any) => q.eq("communityId", communityId).eq("moduleId", module._id))
          .take(limits.perCourse),
      ),
    );
    for (let idx = 0; idx < chunk.length; idx += 1) {
      const module = chunk[idx];
      const live = new Set([String(module._id)]);
      const rows = rowsByModule[idx] as any[];
      let order = 0;
      for (const row of rows) {
        // The same rule as the lessons members are shown: a titled placeholder
        // with nothing in it isn't one.
        if (!communityResourceIsMemberVisiblePage(row, live)) continue;
        lessons.push({ id: row._id, course: String(module.name ?? ""), courseId: module._id, courseOrder: Number(module.sortOrder ?? 0), order: ++order, title: String(row.title) });
        if (lessons.length >= limits.total) return lessons;
      }
    }
  }
  return lessons;
}

// Where a note is filed, checked when it is written: a lesson of this
// community that members can take, or a subject name. A pod's notes take a
// subject only.
// Every lesson a map draws (convex/communityBrain.ts): a builder moving a
// note may pick any of them.
export const MAP_LESSONS = { total: 2_000, perCourse: 500 };

async function resolveAbout(ctx: any, communityId: any, scope: ScopeKey, raw: string, ownTitle?: string, lessonLimits?: { total: number; perCourse: number }): Promise<{ aboutLessonId?: any; subject?: string } | { error: string }> {
  const about = parseMemoryAbout(raw);
  if (!about) return { error: "about_invalid" };
  if (about.kind === "subject") {
    // A subject groups notes; a note's own name groups nothing.
    const named = about.name.toLowerCase();
    const notes: any[] = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY);
    // The note being written counts too: its own title is no subject for it.
    if (ownTitle?.trim().toLowerCase() === named || notes.some((note) => String(note.title).trim().toLowerCase() === named)) return { error: "about_is_a_title" };
    return { subject: about.name, aboutLessonId: undefined };
  }
  if (parseScopeKey(scope)?.kind === "pod") return { error: "about_lesson_in_pod" };
  const id = ctx.db.normalizeId("communityResources", about.id);
  const lesson = id ? (await liveLessons(ctx, communityId, lessonLimits)).find((entry) => String(entry.id) === String(id)) : null;
  if (!lesson) return { error: "about_lesson_missing" };
  return { aboutLessonId: lesson.id, subject: undefined };
}

// The guide's one write: add a note, or change one of its own. Refusals are
// returned (and kept on the run's record), never thrown, so the guide can
// correct the note and the record survives.
export const observeCommunityMemoryInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    runId: v.id("agentWorkRuns"),
    title: v.string(),
    body: v.string(),
    evidenceRefs: v.array(v.string()),
    supersedes: v.optional(v.string()),
    // Where it belongs: lesson:<id> or a subject name.
    about: v.optional(v.string()),
    nowMs: v.number(),
  },
  handler: async (ctx, args): Promise<Written | Refused> => {
    const run = await openRun(ctx, args.communityId, args.runId);
    if (!run) return { ok: false, code: "run_not_open" };
    const title = normalizeCommunityNoteTitle(args.title);
    const body = normalizeCommunityNoteBody(args.body);
    if (!title || !body) return refuse(ctx, run, args.title, "title_or_body_missing");

    const parsed = parseMemoryEvidenceRefs(args.evidenceRefs);
    if ("error" in parsed) return refuse(ctx, run, title, parsed.error);
    const scope = scopeOfRun(run);
    for (const ref of parsed.refs) {
      const refusal = memoryEvidenceRefusal(await evidenceFacts(ctx, args.communityId, ref, scope));
      if (refusal) return refuse(ctx, run, title, refusal);
    }
    const refs = parsed.refs.map((ref) => ref.raw);
    const removals = await removalsFor(ctx, scope).order("desc").take(REMOVALS_SCAN);
    if (memoryEvidenceWasRemoved(refs, removals)) return refuse(ctx, run, title, "evidence_removed");
    const filed = args.about ? await resolveAbout(ctx, args.communityId, scope, args.about, title) : {};
    if ("error" in filed) return refuse(ctx, run, title, filed.error);

    if (args.supersedes) {
      const note = await noteBySlug(ctx, scope, args.supersedes);
      if (!note) return refuse(ctx, run, title, "note_missing");
      if (noteAuthorKind(note) !== "guide") return refuse(ctx, run, title, "builder_note");
      await insertRevision(ctx, scope, {
        communityId: args.communityId, slug: note.slug, change: "changed", runId: run._id, createdAt: args.nowMs,
        ...(note.lastRunId ? { previousRunId: note.lastRunId } : {}),
        before: { title: note.title, bodyMd: note.bodyMd, source: note.source, authorKind: "guide", evidenceRefs: note.evidenceRefs ?? [] },
      });
      await ctx.db.patch(note._id, {
        title, bodyMd: body, searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
        evidenceRefs: refs, lastRunId: run._id, updatedAt: args.nowMs,
        // Rewritten without saying where it belongs: it stays where it was.
        ...filed,
      });
      await ctx.db.patch(run._id, { changed: [...new Set([...run.changed, note.slug])] });
      return { ok: true, slug: note.slug, title, change: "changed" };
    }

    const existing = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1);
    // Deduplicate: if a guide-authored note in this scope already has the exact
    // same normalized title (for example, when a review retries memory.apply on
    // a follow-up step), update it in place instead of cloning a -2 duplicate.
    const normalizedTitleKey = title.toLowerCase();
    const duplicate = existing.find(
      (row: any) =>
        noteAuthorKind(row) === "guide" &&
        (normalizeCommunityNoteTitle(String(row.title ?? "")) ?? "").toLowerCase() === normalizedTitleKey,
    );
    if (duplicate) {
      const sameRefs =
        Array.isArray(duplicate.evidenceRefs) &&
        duplicate.evidenceRefs.length === refs.length &&
        refs.every((ref, index) => duplicate.evidenceRefs[index] === ref);
      const sameFiling =
        (!("aboutLessonId" in filed) || String(duplicate.aboutLessonId ?? "") === String(filed.aboutLessonId ?? "")) &&
        (!("subject" in filed) || (duplicate.subject ?? undefined) === filed.subject);
      if (duplicate.bodyMd === body && sameRefs && sameFiling) {
        return { ok: true, slug: duplicate.slug, title: duplicate.title, change: "changed" };
      }
      await insertRevision(ctx, scope, {
        communityId: args.communityId, slug: duplicate.slug, change: "changed", runId: run._id, createdAt: args.nowMs,
        ...(duplicate.lastRunId ? { previousRunId: duplicate.lastRunId } : {}),
        before: { title: duplicate.title, bodyMd: duplicate.bodyMd, source: duplicate.source, authorKind: "guide", evidenceRefs: duplicate.evidenceRefs ?? [] },
      });
      await ctx.db.patch(duplicate._id, {
        title, bodyMd: body, searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
        evidenceRefs: refs, lastRunId: run._id, updatedAt: args.nowMs,
        ...filed,
      });
      await ctx.db.patch(run._id, { changed: [...new Set([...run.changed, duplicate.slug])] });
      return { ok: true, slug: duplicate.slug, title, change: "changed" };
    }

    if (run.added.length >= MEMORY_NEW_NOTES_PER_RUN) return refuse(ctx, run, title, "run_note_limit");
    if (existing.length >= COMMUNITY_NOTES_MAX_PER_COMMUNITY) return refuse(ctx, run, title, "notes_full");
    const taken = new Set<string>(existing.map((row: any) => row.slug));
    const base = communityNoteSlug(title);
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base.slice(0, 60)}-${n}`;
    await insertNote(ctx, scope, {
      communityId: args.communityId, slug, title, bodyMd: body, source: "learned", authorKind: "guide",
      evidenceRefs: refs, lastRunId: run._id, searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
      ...filed, createdAt: args.nowMs, updatedAt: args.nowMs,
    });
    await insertRevision(ctx, scope, { communityId: args.communityId, slug, change: "added", runId: run._id, createdAt: args.nowMs });
    await ctx.db.patch(run._id, { added: [...run.added, slug] });
    return { ok: true, slug, title, change: "added" };
  },
});

// Files a note that exists where it belongs, without rewriting it: the guide
// during a review (a builder's note too: filing changes where it sits, never
// what it says).
export const fileCommunityNoteInternal = internalMutation({
  args: { communityId: v.id("communities"), runId: v.id("agentWorkRuns"), slug: v.string(), about: v.string() },
  handler: async (ctx, args): Promise<{ ok: true; slug: string } | Refused> => {
    const run = await openRun(ctx, args.communityId, args.runId);
    if (!run) return { ok: false, code: "run_not_open" };
    const scope = scopeOfRun(run);
    const note = await noteBySlug(ctx, scope, args.slug);
    if (!note) return { ok: false, code: "note_missing" };
    const filed = await resolveAbout(ctx, args.communityId, scope, args.about);
    if ("error" in filed) return { ok: false, code: filed.error };
    await ctx.db.patch(note._id, filed);
    return { ok: true, slug: note.slug };
  },
});

// memory.md: the guide rewrites the whole index during a review.
export const writeCommunityMemoryIndexInternal = internalMutation({
  args: { communityId: v.id("communities"), runId: v.id("agentWorkRuns"), bodyMd: v.string(), nowMs: v.number() },
  handler: async (ctx, args): Promise<{ ok: true } | Refused> => {
    const run = await openRun(ctx, args.communityId, args.runId);
    if (!run) return { ok: false, code: "run_not_open" };
    const scope = scopeOfRun(run);
    const notes = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY);
    const refusal = memoryIndexRefusal(args.bodyMd, new Set<string>(notes.map((note: any) => note.slug)));
    if (refusal) return refuse(ctx, run, "memory.md", refusal);
    const current = await memoryIndexFor(ctx, scope);
    await insertRevision(ctx, scope, {
      communityId: args.communityId, slug: "memory.md", change: "index", runId: run._id, createdAt: args.nowMs,
      ...(current?.runId ? { previousRunId: current.runId } : {}),
      ...(current ? { before: { title: "memory.md", bodyMd: current.bodyMd } } : {}),
    });
    const bodyMd = args.bodyMd.trim();
    if (current) await ctx.db.patch(current._id, { bodyMd, runId: run._id, updatedAt: args.nowMs });
    else await insertMemoryIndex(ctx, scope, { communityId: args.communityId, bodyMd, runId: run._id, updatedAt: args.nowMs });
    return { ok: true };
  },
});

// Ends a review. A review that changed nothing is "empty": nothing to show.
export const finishMemoryReviewRunInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    runId: v.id("agentWorkRuns"),
    failed: v.optional(v.boolean()),
    errorCode: v.optional(v.string()),
    summary: v.optional(v.string()),
    promptTokens: v.optional(v.number()),
    completionTokens: v.optional(v.number()),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const run = await openRun(ctx, args.communityId, args.runId);
    if (!run) return null;
    const wrote = run.added.length + run.changed.length > 0 || Boolean(await revisionsForRun(ctx, run._id).first());
    const status = args.failed ? "failed" : wrote ? "done" : "empty";
    await ctx.db.patch(run._id, {
      status, finishedAt: args.nowMs,
      ...(args.summary ? { summary: args.summary.trim().slice(0, 1_000) } : {}),
      ...(args.errorCode ? { errorCode: args.errorCode } : {}),
      ...(args.promptTokens !== undefined ? { promptTokens: args.promptTokens } : {}),
      ...(args.completionTokens !== undefined ? { completionTokens: args.completionTokens } : {}),
    });
    return { status };
  },
});

export const readCommunityMemoryIndexInternal = internalQuery({
  args: { communityId: v.id("communities"), podRoomId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const scope = await scopeFor(ctx, args.communityId, args.podRoomId);
    if (!scope) return null;
    const row = await memoryIndexFor(ctx, scope);
    return row ? { bodyMd: row.bodyMd, updatedAt: row.updatedAt } : null;
  },
});

// ---------- a builder's side

const viewerArgs = { userId: v.optional(v.id("users")), authSubject: v.optional(v.string()), communityId: v.id("communities") };

async function manager(ctx: any, args: { userId?: any; authSubject?: string; communityId: any }) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, userId: args.userId, authSubject: args.authSubject ?? null });
  await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
  await requireCommunityManager({ ctx, communityId: args.communityId, userId });
  return userId;
}

// Who may correct a scope's memory: builders for every scope; a pod's hosts
// for their own pod only while they still have active pod access.
async function authenticateCommunityMember(
  ctx: any,
  args: { userId?: any; authSubject?: string; communityId: any },
) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, userId: args.userId, authSubject: args.authSubject ?? null });
  await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
  return userId;
}

async function memoryEditor(
  ctx: any,
  args: { userId?: any; authSubject?: string; communityId: any },
  scope: ScopeKey,
  verifiedUserId?: any,
) {
  const userId = verifiedUserId ?? (await authenticateCommunityMember(ctx, args));
  const isBuilder = await requireCommunityManager({ ctx, communityId: args.communityId, userId }).then(() => true, () => false);
  if (isBuilder) return userId;
  const pod = parseScopeKey(scope);
  if (pod?.kind === "pod") {
    const room = await podRoom(ctx, args.communityId, pod.id);
    if (!room) throw new Error("community_forbidden");
    const actor = await resolveCommunityChannelActor({ ctx, communityId: args.communityId, userId });
    const record = await ctx.db.query("communityPods")
      .withIndex("by_community_channel", (q: any) => q.eq("communityId", args.communityId).eq("channelId", room._id)).first();
    if (
      record?.hostUserIds?.some((id: any) => String(id) === String(userId)) &&
      (await getCommunityChannelCapabilities({ ctx, channel: room, actor })).canRead
    ) {
      return userId;
    }
  }
  throw new Error("community_forbidden");
}

// Removes a guide note and remembers what it was learned from.
export async function removeGuideNote(ctx: any, note: any, removedByUserId: any, nowMs: number) {
  await insertRemoval(ctx, (note.scopeKey as ScopeKey | undefined) ?? communityScopeKey(note.communityId), {
    communityId: note.communityId, slug: note.slug, title: note.title, evidenceRefs: note.evidenceRefs ?? [],
    ...(removedByUserId ? { removedByUserId } : {}), createdAt: nowMs,
  });
  await ctx.db.delete(note._id);
}

// What a guide note was learned from, for whoever may correct it: each post
// or reply it cites, with its place, who wrote it, a short excerpt and when.
// A source deleted or moved out of the note's place since shows as gone.
const SOURCE_EXCERPT_CHARS = 240;
export const listNoteSources = query({
  args: { ...viewerArgs, slug: v.string(), podRoomId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await authenticateCommunityMember(ctx, args);
    const scope = await scopeFor(ctx, args.communityId, args.podRoomId);
    if (!scope) throw new Error("semantic_not_found");
    await memoryEditor(ctx, args, scope, userId);
    const note = await noteBySlug(ctx, scope, args.slug);
    if (!note) throw new Error("semantic_not_found");
    const names = new Map<string, string | null>();
    const sources = [];
    for (const raw of (note.evidenceRefs ?? []) as string[]) {
      const ref = parseMemoryEvidenceRef(raw);
      if (!ref) continue;
      const facts = await evidenceFacts(ctx, args.communityId, ref, scope);
      if (!facts.exists || !facts.communityMatches || !facts.live || !facts.inScope || !facts.sharedVisibility) {
        sources.push({ ref: raw, kind: ref.kind, available: false as const });
        continue;
      }
      if (ref.kind === "call") {
        const callRow: any = await ctx.db.get(ctx.db.normalizeId("communityCallMemories", ref.id)!);
        sources.push({
          ref: raw,
          kind: "call" as const,
          available: true as const,
          channel_slug: null,
          channel_name: String(callRow?.title ?? "Community call"),
          author: null,
          excerpt: String(callRow?.summaryMd ?? "").trim().slice(0, SOURCE_EXCERPT_CHARS),
          created_at: new Date(Number(callRow?.occurrenceStartsAt ?? callRow?.createdAt ?? Date.now())).toISOString(),
        });
        continue;
      }
      const row: any = await ctx.db.get(ctx.db.normalizeId(ref.kind === "post" ? "communityInteractionRoots" : "communityInteractionReplies", ref.id)!);
      const channel: any = row.channelId ? await ctx.db.get(row.channelId) : null;
      let author: string | null = null;
      if (row.actorUserId) {
        const key = String(row.actorUserId);
        if (!names.has(key)) {
          const user: any = await ctx.db.get(row.actorUserId);
          names.set(key, user?.displayName ?? (user?.handle ? `@${user.handle}` : null));
        }
        author = names.get(key) ?? null;
      }
      sources.push({
        ref: raw, kind: ref.kind, available: true as const,
        channel_slug: channel?.slug ?? null, channel_name: channel?.name ?? null,
        author, excerpt: String(row.contentSummary ?? "").trim().slice(0, SOURCE_EXCERPT_CHARS),
        created_at: new Date(row.createdAt).toISOString(),
      });
    }
    return { slug: note.slug, sources };
  },
});

// A builder moves a note on the community brain: under another lesson, or a
// subject. The same rules as the guide's filing (resolveAbout), so a refusal
// is returned, not thrown, for the page to say why. Where a note sits
// changes; what it says and who wrote it do not.
export const fileCommunityNote = mutation({
  args: { ...viewerArgs, slug: v.string(), about: v.string() },
  handler: async (ctx, args): Promise<{ ok: true } | Refused> => {
    await manager(ctx, args);
    const scope = communityScopeKey(args.communityId);
    const note = await noteBySlug(ctx, scope, args.slug);
    if (!note) throw new Error("semantic_not_found");
    // Any lesson the map offered: the same reach as the map's own read.
    const filed = await resolveAbout(ctx, args.communityId, scope, args.about, String(note.title), MAP_LESSONS);
    if ("error" in filed) return { ok: false, code: filed.error };
    await ctx.db.patch(note._id, filed);
    return { ok: true };
  },
});

// Undo one guide note: its last change is put back; a note the guide added is
// removed, and its posts won't bring it back.
export const undoLearnedNote = mutation({
  args: { ...viewerArgs, slug: v.string(), podRoomId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const verifiedUserId = await authenticateCommunityMember(ctx, args);
    const scope = await scopeFor(ctx, args.communityId, args.podRoomId);
    if (!scope) throw new Error("semantic_not_found");
    const userId = await memoryEditor(ctx, args, scope, verifiedUserId);
    const note = await noteBySlug(ctx, scope, args.slug);
    if (!note || noteAuthorKind(note) !== "guide") throw new Error("semantic_not_found");
    const nowMs = Date.now();
    const last = (await revisionsForSlug(ctx, scope, args.slug).order("desc").take(10)).find((row: any) => !row.undoneAt && row.change !== "index");
    if (last?.change === "changed" && last.before) {
      const before = last.before;
      await ctx.db.patch(note._id, {
        title: before.title, bodyMd: before.bodyMd, evidenceRefs: before.evidenceRefs ?? [],
        searchText: buildCommunityNoteSearchText({ title: before.title, bodyMd: before.bodyMd }), updatedAt: nowMs,
        lastRunId: last.previousRunId,
      });
      await ctx.db.patch(last._id, { undoneAt: nowMs });
      return { undone: "changed" as const };
    }
    await removeGuideNote(ctx, note, userId, nowMs);
    if (last) await ctx.db.patch(last._id, { undoneAt: nowMs });
    return { undone: "removed" as const };
  },
});

// Undo a whole review: every note it added goes, every note it changed goes
// back, and memory.md is put back.
export const undoMemoryRun = mutation({
  args: { ...viewerArgs, runId: v.id("agentWorkRuns") },
  handler: async (ctx, args) => {
    const verifiedUserId = await authenticateCommunityMember(ctx, args);
    const run = await ctx.db.get(args.runId);
    if (!run || String(run.communityId) !== String(args.communityId)) throw new Error("semantic_not_found");
    const userId = await memoryEditor(ctx, args, scopeOfRun(run), verifiedUserId);
    if (run.status === "undone") return { undone: 0 };
    const nowMs = Date.now();
    // Newest first, in the order they were written (a review can change the
    // same note twice within one moment).
    const scope = scopeOfRun(run);
    const revisions = (await revisionsForRun(ctx, run._id).order("desc").collect())
      .filter((row: any) => !row.undoneAt);
    let undone = 0;
    let kept = 0;
    for (const revision of revisions) {
      if (revision.change === "index") {
        const index = await memoryIndexFor(ctx, scope);
        // A later review rewrote memory.md since: its version stays.
        if (index && String(index.runId ?? "") !== String(run._id)) { kept += 1; continue; }
        if (index && revision.before) await ctx.db.patch(index._id, { bodyMd: revision.before.bodyMd, runId: revision.previousRunId, updatedAt: nowMs });
        else if (index) await ctx.db.delete(index._id);
      } else {
        const note = await noteBySlug(ctx, scope, revision.slug);
        // A later review changed the note since: its work stays.
        if (note && String(note.lastRunId ?? "") !== String(run._id)) { kept += 1; continue; }
        // A builder took the note over since: it is theirs now, and stays.
        if (note && noteAuthorKind(note) === "guide") {
          if (revision.change === "added") await removeGuideNote(ctx, note, userId, nowMs);
          else if (revision.before) {
            // Back to how it was, in the hands of the review that wrote that version.
            await ctx.db.patch(note._id, {
              title: revision.before.title, bodyMd: revision.before.bodyMd, evidenceRefs: revision.before.evidenceRefs ?? [],
              searchText: buildCommunityNoteSearchText({ title: revision.before.title, bodyMd: revision.before.bodyMd }), updatedAt: nowMs,
              lastRunId: revision.previousRunId,
            });
          }
        }
      }
      await ctx.db.patch(revision._id, { undoneAt: nowMs });
      undone += 1;
    }
    // A review whose work a later one built on stays open: undo the later one
    // first, then this one.
    if (kept === 0) await ctx.db.patch(run._id, { status: "undone" });
    return { undone, kept };
  },
});

// The reviews a builder can read and undo, newest first.
export const listMemoryRuns = query({
  args: { ...viewerArgs, limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await manager(ctx, args);
    const limit = Math.max(1, Math.min(RUNS_LIST_MAX, Math.floor(args.limit ?? 10)));
    const runs = await runsOfCommunity(ctx, args.communityId).order("desc").take(limit * 3);
    const places = new Map<string, string | null>();
    const out = [];
    for (const run of runs.filter((run: any) => run.status === "done" || run.status === "undone").slice(0, limit)) {
      // Which memory a night wrote: the community's, or a pod's (by name).
      const scope = parseScopeKey(scopeOfRun(run));
      if (scope?.kind === "pod" && !places.has(scope.id)) {
        const room = await podRoom(ctx, args.communityId, scope.id);
        places.set(scope.id, room ? String(room.name ?? "") : null);
      }
      out.push({
        id: String(run._id), status: run.status, added: run.added, changed: run.changed, refused: run.refused.length,
        summary: run.summary ?? null, created_at: new Date(run.createdAt).toISOString(),
        pod: scope?.kind === "pod" ? { room_id: scope.id, name: places.get(scope.id) ?? null } : null,
      });
    }
    return out;

  },
});

// ---------- what the nightly review reads, in one prompt

// The guide's newest notes are shown whole, within a budget, so it can
// rewrite one instead of repeating it; only those can be rewritten in this
// review. Builders' notes (which it never changes) show their start; older
// notes their title.
const NOTES_WITH_TEXT = 40;
const BUILDER_NOTE_SHOWN_CHARS = 600;
const WHOLE_NOTES_BUDGET_CHARS = 24_000;
const NOTES_LISTED_MAX = 200;

async function authorWord(ctx: any, row: any, names: Map<string, string>): Promise<string> {
  if (row.actorType !== "human" || !row.actorUserId) return "the guide";
  const key = String(row.actorUserId);
  if (!names.has(key)) {
    const user = await ctx.db.get(row.actorUserId);
    names.set(key, user?.handle ? `@${user.handle}` : user?.displayName ?? "a member");
  }
  return names.get(key)!;
}

// Everything the review needs: memory.md, the notes the community has, and
// what people said in its open channels since the last review, oldest
// first, each post and reply with the name a note cites. At most
// MEMORY_REVIEW_POSTS_MAX posts: with more, the review reads through the
// last one shown (readUntil) and the next review reads the rest. A reply in
// a thread that was deleted isn't readable, so it isn't shown or counted.
export const readMemoryReviewInputInternal = internalQuery({
  // A pod's review reads its own room only; the community's, its open channels.
  args: { communityId: v.id("communities"), sinceMs: v.number(), untilMs: v.number(), podRoomId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const room = args.podRoomId ? await podRoom(ctx, args.communityId, args.podRoomId) : null;
    if (args.podRoomId && !room) return { posts: 0, readUntil: args.untilMs, text: "", rewritable: [] as string[] };
    const channels = room ? [room] : await ctx.db.query("communityChannels")
      .withIndex("by_community_access_status_position", (q) => q.eq("communityId", args.communityId).eq("accessMode", "all_members").eq("status", "active"))
      .take(100);
    const liveRoots = new Map<string, boolean>();
    const rows: Array<{ row: any; kind: "post" | "reply"; channelName: string; order: number }> = [];
    for (let start = 0; start < channels.length; start += MEMORY_SCAN_CONCURRENCY) {
      const chunk = channels.slice(start, start + MEMORY_SCAN_CONCURRENCY);
      const scanned = await Promise.all(
        chunk.map(async (channel, offset) => {
          const order = start + offset;
          const [communityRoots, publicRoots, communityReplies, publicReplies] = await Promise.all([
            ctx.db.query("communityInteractionRoots").withIndex("by_community_channel_visibility_status_createdAt", (q: any) => q
              .eq("communityId", args.communityId).eq("channelId", channel._id).eq("visibilityScope", "community").eq("status", "live")
              .gt("createdAt", args.sinceMs).lte("createdAt", args.untilMs)).take(MEMORY_REVIEW_POSTS_MAX + 1),
            ctx.db.query("communityInteractionRoots").withIndex("by_community_channel_visibility_status_createdAt", (q: any) => q
              .eq("communityId", args.communityId).eq("channelId", channel._id).eq("visibilityScope", "public").eq("status", "live")
              .gt("createdAt", args.sinceMs).lte("createdAt", args.untilMs)).take(MEMORY_REVIEW_POSTS_MAX + 1),
            ctx.db.query("communityInteractionReplies").withIndex("by_community_channel_visibility_status_createdAt", (q: any) => q
              .eq("communityId", args.communityId).eq("channelId", channel._id).eq("visibilityScope", "community").eq("status", "live")
              .gt("createdAt", args.sinceMs).lte("createdAt", args.untilMs)).take(MEMORY_REVIEW_POSTS_MAX + 1),
            ctx.db.query("communityInteractionReplies").withIndex("by_community_channel_visibility_status_createdAt", (q: any) => q
              .eq("communityId", args.communityId).eq("channelId", channel._id).eq("visibilityScope", "public").eq("status", "live")
              .gt("createdAt", args.sinceMs).lte("createdAt", args.untilMs)).take(MEMORY_REVIEW_POSTS_MAX + 1),
          ]);
          return {
            order,
            channelName: channel.name,
            roots: [...(communityRoots as any[]), ...(publicRoots as any[])],
            replies: [...(communityReplies as any[]), ...(publicReplies as any[])],
          };
        }),
      );
      const missingRootIds: any[] = [];
      const seenMissing = new Set<string>();
      for (const entry of scanned) {
        for (const reply of entry.replies) {
          const key = String(reply.rootId);
          if (!liveRoots.has(key) && !seenMissing.has(key)) {
            seenMissing.add(key);
            missingRootIds.push(reply.rootId);
          }
        }
      }
      for (let rStart = 0; rStart < missingRootIds.length; rStart += MEMORY_LOOKUP_CONCURRENCY) {
        const rootChunk = missingRootIds.slice(rStart, rStart + MEMORY_LOOKUP_CONCURRENCY);
        const loaded = await Promise.all(rootChunk.map((rootId) => ctx.db.get(rootId)));
        rootChunk.forEach((rootId, idx) => {
          liveRoots.set(String(rootId), ((loaded[idx] as any)?.status) === "live");
        });
      }
      for (const entry of scanned) {
        for (const row of entry.roots) {
          rows.push({ row, kind: "post", channelName: entry.channelName, order: entry.order });
        }
        for (const row of entry.replies) {
          if (!liveRoots.get(String(row.rootId))) continue;
          rows.push({ row, kind: "reply", channelName: entry.channelName, order: entry.order });
        }
      }
    }
    rows.sort((a, b) => a.row.createdAt - b.row.createdAt);
    const shown = rows.slice(0, MEMORY_REVIEW_POSTS_MAX);
    const readUntil = rows.length > MEMORY_REVIEW_POSTS_MAX ? shown[shown.length - 1].row.createdAt : args.untilMs;
    // Posts at the same instant as the last one shown are read now too.
    const read = rows.filter((entry) => entry.row.createdAt <= readUntil)
      // Shown channel by channel, oldest first in each.
      .sort((a, b) => a.order - b.order || a.row.createdAt - b.row.createdAt);
    if (read.length === 0) return { posts: 0, readUntil, text: "", rewritable: [] as string[] };

    const scope = room ? podScopeKey(room._id) : communityScopeKey(args.communityId);
    const names = new Map<string, string>();
    const uniqueAuthors = Array.from(
      new Map(
        read
          .filter(({ row }) => row.actorType === "human" && row.actorUserId)
          .map(({ row }) => [String(row.actorUserId), row]),
      ).values(),
    );
    const [index, notes, communityIndex, lessons] = await Promise.all([
      memoryIndexFor(ctx, scope),
      notesByUpdated(ctx, scope).order("desc").take(NOTES_LISTED_MAX),
      room ? memoryIndexFor(ctx, communityScopeKey(args.communityId)) : Promise.resolve(null),
      room ? Promise.resolve([]) : liveLessons(ctx, args.communityId),
      (async () => {
        for (let start = 0; start < uniqueAuthors.length; start += MEMORY_LOOKUP_CONCURRENCY) {
          const chunk = uniqueAuthors.slice(start, start + MEMORY_LOOKUP_CONCURRENCY);
          await Promise.all(chunk.map((row) => authorWord(ctx, row, names)));
        }
      })(),
    ]);
    const lines: string[] = [];
    if (room) {
      // The community's memory, for context: the pod already knows it.
      lines.push("# The community's memory.md (context only: never copy it into this pod's notes)", "", communityIndex?.bodyMd?.trim() || "_Nothing yet._", "");
    }
    lines.push(room ? `# The ${String(room.name ?? "")} pod's memory.md` : "# memory.md", "", index?.bodyMd?.trim() || "_Nothing yet._", "");
    // Where notes are filed: the lessons (the community's only) and the subjects in use.
    const lessonIds = new Set(lessons.map((lesson) => String(lesson.id)));
    if (lessons.length) {
      lines.push("# The lessons (file a note under the one it adds to)", "");
      for (const lesson of lessons) lines.push(`- lesson:${String(lesson.id)} · ${lesson.course} › ${lesson.order}. ${lesson.title}`);
      lines.push("");
    }
    // A filing that no longer holds reads as unfiled, so this review files it
    // again: a lesson that has gone, or a subject that isn't one by today's
    // rules (too long, or some note's own title).
    const titles = new Set(notes.map((note: any) => String(note.title).trim().toLowerCase()));
    const subjectOf = (note: any): string | null => {
      const about = note.subject ? parseMemoryAbout(note.subject) : null;
      return about?.kind === "subject" && !titles.has(about.name.toLowerCase()) ? about.name : null;
    };
    const subjects = [...new Set(notes.map(subjectOf).filter(Boolean) as string[])].sort();
    if (subjects.length) lines.push(`# Subjects in use: ${subjects.join(" · ")}`, "");
    const filedAs = (note: any) => note.aboutLessonId && lessonIds.has(String(note.aboutLessonId)) ? `filed: lesson:${String(note.aboutLessonId)}`
      : subjectOf(note) ? `filed: ${subjectOf(note)}` : "unfiled";
    lines.push(`# The notes (${notes.length}${notes.length === NOTES_LISTED_MAX ? ", newest first" : ""})`, "");
    if (notes.length === 0) lines.push("_None yet._");
    const rewritable: string[] = [];
    let wholeChars = 0;
    notes.forEach((note: any, i: number) => {
      const body = note.bodyMd.trim();
      if (noteAuthorKind(note) === "builder") {
        lines.push(`- memory/${note.slug}.md · ${note.title} · by a builder · ${filedAs(note)}`);
        if (i < NOTES_WITH_TEXT) lines.push(`  > ${body.replace(/\s+/g, " ").slice(0, BUILDER_NOTE_SHOWN_CHARS)}`);
        return;
      }
      const whole = i < NOTES_WITH_TEXT && wholeChars + body.length <= WHOLE_NOTES_BUDGET_CHARS;
      lines.push(`- memory/${note.slug}.md · ${note.title} · by you${whole ? "" : " (not shown; can't be rewritten in this review)"} · ${filedAs(note)}`);
      if (whole) {
        wholeChars += body.length;
        rewritable.push(note.slug);
        lines.push(...body.split("\n").map((line: string) => `  > ${line}`));
      }
    });
    lines.push("", `# What people said, ${new Date(args.sinceMs).toISOString()} to ${new Date(readUntil).toISOString()}`);
    let current = "";
    for (const { row, kind, channelName } of read) {
      if (channelName !== current) {
        current = channelName;
        lines.push("", `## #${channelName}`);
      }
      const where = kind === "reply" ? ` (reply to post:${String(row.rootId)})` : "";
      const text = String(row.contentSummary ?? "").replace(/\s+/g, " ").trim().slice(0, MEMORY_REVIEW_POST_CHARS);
      // What the guide itself said is context, never evidence: no name to cite.
      const said = row.actorType === "human" && row.actorUserId
        ? `${kind}:${String(row._id)}${where} · ${await authorWord(ctx, row, names)}`
        : `the guide (not citable)${where}`;
      lines.push(`- ${said} · ${new Date(row.createdAt).toISOString()}`, `  > ${text}`);
    }
    if (readUntil < args.untilMs) lines.push("", "The rest is read in the next review.");
    return { posts: read.length, readUntil, text: lines.join("\n"), rewritable };
  },
});

// ---------- when the nightly review is due (run by communityMemoryReview.ts)

export async function communityTimeZone(ctx: any, communityId: any): Promise<string | null> {
  const settings = await ctx.db.query("communityFounderBriefSettings").withIndex("by_community", (q: any) => q.eq("communityId", communityId)).first();
  return settings?.timeZone ?? null;
}

// Schedules a work row's job: the nightly review, or a place's brief.
export async function scheduleAgentWork(ctx: any, workId: any, atMs: number) {
  const work = await ctx.db.get(workId);
  const job = work?.kind === "brief"
    ? (internal as any).communityBriefs.runCommunityBriefInternal
    : work?.kind === "reply_draft"
      ? (internal as any).communityReplyDrafts.runReplyDraftInternal
      : (internal as any).communityMemoryReview.runMemoryReviewInternal;
  await ctx.scheduler.runAt(atMs, job, { workId });
}

// Called where people's posts and replies are written: counts what the next
// review has to read, and makes it due if it isn't already.
export async function markCommunityMemoryReviewDue(ctx: any, args: { communityId: any; channelId: any; actorType: string; nowMs: number }) {
  if (args.actorType !== "human" || !args.channelId) return;
  const channel = await ctx.db.get(args.channelId);
  if (!channel || channel.status !== "active" || String(channel.communityId) !== String(args.communityId)) return;
  // An open channel feeds the community's memory; a pod's room feeds that
  // pod's, and only where the guide works (a builder seated it there).
  let scope: ScopeKey;
  if (channel.accessMode === "all_members") scope = communityScopeKey(args.communityId);
  else if (channel.accessMode === "restricted" && await guideSeatedInPod(ctx, channel._id)) scope = podScopeKey(channel._id);
  else return;
  const work = await workFor(ctx, scope, "memory_review");
  if (work?.dueAt && work.pending > 0) {
    // Already scheduled: zero-write fast path unless a run is actively leased
    // (in which case flip dirtyWhileLeased at most once per lease window).
    const leased = typeof work.leaseUntil === "number" && work.leaseUntil > args.nowMs;
    if (leased && !work.dirtyWhileLeased) {
      await ctx.db.patch(work._id, { pending: work.pending + 1, dirtyWhileLeased: true, updatedAt: args.nowMs });
    }
    return;
  }
  const dueAt = nextMemoryReviewAtMs(args.nowMs, await communityTimeZone(ctx, args.communityId));
  if (work) {
    await ctx.db.patch(work._id, { pending: work.pending + 1, firstPendingAt: work.firstPendingAt ?? args.nowMs, dueAt, failures: 0, updatedAt: args.nowMs });
    await scheduleAgentWork(ctx, work._id, dueAt);
  } else {
    // The first review reads the last day, not the community's whole past.
    const workId = await insertWork(ctx, scope, {
      communityId: args.communityId, kind: "memory_review", pending: 1, firstPendingAt: args.nowMs,
      reviewedThrough: args.nowMs - 24 * 60 * 60_000, dueAt, failures: 0, createdAt: args.nowMs, updatedAt: args.nowMs,
    });
    await scheduleAgentWork(ctx, workId, dueAt);
  }
}

