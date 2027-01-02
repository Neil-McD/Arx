import { internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { v, type ObjectType } from "convex/values";
import { buildCommunityConversationThreadKey, parseCommunityConversationIdentity, COMMUNITY_CONVERSATION_PREFIX } from "../shared/communityConversationIdentity";
import { resolveAuthenticatedSubject } from "./authIdentity";
import { wakePausedCommunityHeartbeatIfNeeded } from "./communityHeartbeatWake";
import {
  mergeRuntimeWorkingStateTaskLedger,
  summarizeRuntimeWorkingStateFromEvents,
} from "../shared/runtimeWorkingStateLedger";
import {
  requireCommunityChatAccess,
} from "./communityCore";
import { DEFAULT_ACTIVE_MODEL_ID } from "../shared/modelCatalog";
import {
  isReadOnlyLegacyCommunityAgentThreadKey,
} from "../shared/runtimeInvocationSurface";
import { COMMUNITY_AGENT_CONTEXT_PAGE_SIZE } from "../shared/communityAgentConversationContext";
import { projectRuntimeCommunityContextEventPayload } from "../shared/runtimeCommunityContextReceipt";
import {
  RUNTIME_PROVIDER_CONTEXT_ATTESTATION_EVENT_TYPE,
  canonicalRuntimeProviderContextJson,
  parseRuntimeProviderContextAttestation,
} from "../shared/runtimeProviderContextAttestation";
import {
  COMMUNITY_AGENT_ATTACHMENT_PENDING_TTL_MS,
  type CloudThreadAttachmentClaimLike,
  type CloudThreadAttachmentUploadTicketLike,
  attachCommunityAgentClaimsToMessage,
  claimStoredCloudCommunityAgentAttachmentCore,
  deleteCloudStorageObjectIfPresent,
  deleteCommunityAgentClaimsForMessage,
  listStoredCloudMessageStorageIds,
  mapCloudMessageContentJsonForRead,
  normalizeCommunityAgentMessageContent,
  prepareCloudCommunityAgentAttachmentUploadCore,
} from "./threadAttachmentsCore";
import {
  type ThreadWorkingStateLike,
  buildRunStartedWorkingState,
  compactThreadWorkingState,
  extractThreadMessageText,
} from "./threadWorkingStateCore";
import {
  finalizeFounderInferenceFailureInTransaction,
  getUniqueFounderInferenceReceiptByKey,
  settleAuthorizedFounderInferenceReceipt,
} from "./founderInferenceCore";
import { founderProviderRequestUsageValidator } from "./founderPlanPricing";

type ThreadLike = {
  connectedAppId?: string;
  _id: any;
  ownerId: any;
  title?: string;
  titleSource: "auto" | "manual";
  communityId?: string;
  modelId?: string;
  contextVersion?: number;
  workingState?: ThreadWorkingStateLike;
  latestUserVisibleCompletedRunId?: string;
  lastSeenUserVisibleCompletedRunId?: string;
  lastSeq?: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  threadKey?: string;
};

type CloudMessageLike = {
  connectedAppId?: string;
  _id: any;
  ownerId: any;
  threadId: any;
  messageKey: string;
  seq: number;
  role: "user" | "assistant" | "system";
  contentJson: unknown;
  engineId?: string;
  modelId?: string;
  runId?: string;
  createdAt: number;
};

type CommunityAgentChannelLike = {
  _id: any;
  ownerId: any;
  scopeKey?: "global" | "community";
  communityId?: any;
  activeEpisodeId?: any;
  communityNameSnapshot?: string;
  nextOrdinal: number;
  createdAt: number;
  updatedAt: number;
};

type CommunityAgentEpisodeLike = {
  _id: any;
  channelId: any;
  threadId: any;
  ordinal: number;
  status: "active" | "closed";
  startedAt: number;
  closedAt?: number;
  createdAt: number;
  updatedAt: number;
};

type RuntimeRunLike = {
  connectedAppId?: string;
  _id: any;
  ownerId: any;
  threadId: any;
  runId: string;
  lane: string;
  visibility?: "user_visible" | "internal_hidden";
  internalFollowupKind?: string;
  communityId?: any;
  communityContextVersion?: number;
  modelId?: string;
  engineId?: string;
  executionMode?: string;
  contractName?: string;
  contractVersion?: string;
  harnessProfile?: string;
  harnessProfileSource?: string;
  capabilityFamilies?: string[];
  startedContextSnapshot?: unknown;
  activeContextSnapshot?: unknown;
  activeContextSnapshotUpdatedAt?: number;
  finishedContextSnapshot?: unknown;
  pendingUserSteering?: Array<{
    text: string;
    receivedAt: number;
    messageKey?: string;
  }>;
  stopRequestedAt?: number;
  stopReason?: string;
  parkedQuestionId?: any;
  parkedAt?: number;
  status: "running" | "waiting_approval" | "ok" | "error" | "cancelled";
  reason?: string;
  errorCode?: string;
  errorMessage?: string;
  lastEventSeq: number;
  startedAt: number;
  finishedAt?: number;
  createdAt: number;
  updatedAt: number;
};

type RuntimeRunEventLike = {
  _id: any;
  ownerId: any;
  threadId: any;
  runId: string;
  seq: number;
  eventType: string;
  eventKey?: string;
  payload: unknown;
  createdAt: number;
};

const RUNTIME_RUN_STALE_AFTER_MS = 8 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeIdValue(raw: unknown): string {
  return String(raw ?? "").trim();
}

async function resolveOwnerIdForAuthenticatedRequest(args: {
  ctx: any;
  ownerId?: any;
  authSubject?: string | null;
}): Promise<any> {
  const ownerIdInput = normalizeIdValue(args.ownerId);
  const authSubject = await resolveAuthenticatedSubject({
    ctx: args.ctx,
    authSubject: args.authSubject ?? null,
  });
  const user =
    args.ctx?.db?.query
      ? await args.ctx.db
          .query("users")
          .withIndex("by_authSubject", (q: any) => q.eq("authSubject", authSubject))
          .first()
      : await args.ctx.runQuery(internal.threads.getUserByAuthSubjectInternal as any, {
          authSubject,
        });
  if (!user) throw new Error("user_not_found");
  const resolvedOwnerId = normalizeIdValue(user._id);
  if (ownerIdInput && ownerIdInput !== resolvedOwnerId) {
    throw new Error("owner_id_mismatch");
  }
  return user._id;
}

function normalizeThreadKey(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("thread_key_required");
  return value.slice(0, 200);
}

function normalizeThreadTitle(raw: unknown): string | undefined {
  const value = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!value) return undefined;
  return value.slice(0, 140);
}

async function validateThreadCommunityLensAccess(args: {
  ctx: any;
  communityId: string | null | undefined;
  userId: any;
}): Promise<string | undefined> {
  const communityId = String(args.communityId ?? "").trim();
  if (!communityId) return undefined;
  await requireCommunityChatAccess({
    ctx: args.ctx,
    communityId,
    userId: args.userId,
  });
  return communityId;
}

function normalizeContextVersion(value: unknown): number {
  return Number.isFinite(Number(value ?? 0)) ? Number(value ?? 0) : 0;
}

async function resolveRuntimeRunCanonicalCommunityLens(args: {
  ctx: any;
  thread: ThreadLike;
  ownerId: any;
  requestedCommunityId?: any;
  requestedContextVersion?: number;
}): Promise<{
  communityId?: any;
  communityContextVersion?: number;
}> {
  const threadCommunityId = normalizeIdValue(args.thread.communityId);
  if (communityConversationScope(args.thread)) {
    await requireWritableCommunityAgentThread({ ctx: args.ctx, ownerId: args.ownerId, thread: args.thread, role: "user" });
  }
  const requestedCommunityId = normalizeIdValue(args.requestedCommunityId);
  const hasRequestedContextVersion =
    typeof args.requestedContextVersion === "number" &&
    Number.isFinite(args.requestedContextVersion);

  if (!threadCommunityId) {
    if (requestedCommunityId || hasRequestedContextVersion) {
      throw new Error("runtime_run_community_lens_mismatch");
    }
    return {};
  }

  if (requestedCommunityId && requestedCommunityId !== threadCommunityId) {
    throw new Error("runtime_run_community_lens_mismatch");
  }

  const currentContextVersion = Math.max(0, Math.floor(normalizeContextVersion(args.thread.contextVersion)));
  if (hasRequestedContextVersion) {
    const requestedContextVersion = Math.max(0, Math.floor(Number(args.requestedContextVersion)));
    if (requestedContextVersion !== currentContextVersion) {
      throw new Error("runtime_run_community_context_version_conflict");
    }
  }

  const communityId = await validateThreadCommunityLensAccess({
    ctx: args.ctx,
    communityId: threadCommunityId,
    userId: args.ownerId,
  });
  if (!communityId) throw new Error("runtime_run_community_lens_mismatch");
  return {
    communityId,
    communityContextVersion: currentContextVersion,
  };
}

function assertRuntimeRunMatchesRequestedCommunityLens(args: {
  run: RuntimeRunLike;
  requestedCommunityId?: any;
  requestedContextVersion?: number;
}): void {
  const runCommunityId = normalizeIdValue(args.run.communityId);
  const requestedCommunityId = normalizeIdValue(args.requestedCommunityId);
  const hasRequestedContextVersion =
    typeof args.requestedContextVersion === "number" &&
    Number.isFinite(args.requestedContextVersion);

  if (!runCommunityId) {
    if (requestedCommunityId || hasRequestedContextVersion) {
      throw new Error("runtime_run_community_lens_mismatch");
    }
    return;
  }

  if (requestedCommunityId && requestedCommunityId !== runCommunityId) {
    throw new Error("runtime_run_community_lens_mismatch");
  }

  if (hasRequestedContextVersion) {
    const requestedContextVersion = Math.max(0, Math.floor(Number(args.requestedContextVersion)));
    const runContextVersion = Math.max(0, Math.floor(normalizeContextVersion(args.run.communityContextVersion)));
    if (requestedContextVersion !== runContextVersion) {
      throw new Error("runtime_run_community_context_version_conflict");
    }
  }
}

function normalizeRunId(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("run_id_required");
  return value.slice(0, 200);
}

function normalizeRunStatus(raw: unknown): "running" | "waiting_approval" | "ok" | "error" | "cancelled" {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (
    value === "running" ||
    value === "waiting_approval" ||
    value === "ok" ||
    value === "error" ||
    value === "cancelled"
  ) {
    return value;
  }
  throw new Error("run_status_invalid");
}

function isValidAgentDoReceiptKeyForRun(receiptKey: string, runId: string): boolean {
  const base = `member_agent_dock:${runId}`;
  if (receiptKey === base) return true;
  const resumePrefix = `${base}:resume:`;
  if (!receiptKey.startsWith(resumePrefix)) return false;
  const suffix = receiptKey.slice(resumePrefix.length);
  return suffix.length > 0 && suffix.length <= 128 && !/[\s:]/.test(suffix);
}

function normalizeRunLane(raw: unknown): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "platform";
  return value.slice(0, 64);
}

function communityConversationScope(thread: ThreadLike): string | null {
  return parseCommunityConversationIdentity(thread)?.communityId ?? null;
}

async function requireCommunityConversationAccess(ctx: any, thread: ThreadLike) {
  const communityId = communityConversationScope(thread);
  if (!communityId) return;
  await requireCommunityChatAccess({ ctx, communityId, userId: thread.ownerId });
  const episode = await ctx.db.query("memberAgentEpisodes").withIndex("by_thread", (q: any) => q.eq("threadId", thread._id)).unique();
  const channel = episode ? await ctx.db.get(episode.channelId) : null;
  if (!episode || !channel || channel.scopeKey !== "community" || channel.ownerId !== thread.ownerId || channel.communityId !== communityId || episode.ordinal !== parseCommunityConversationIdentity(thread)!.ordinal) {
    throw new Error("community_conversation_relationship_invalid");
  }
}

async function getCloudThreadByThreadKeyInternal(args: {
  ctx: any;
  ownerId: any;
  threadKey: string;
}): Promise<ThreadLike | null> {
  const row = await args.ctx.db
    .query("threads")
    .withIndex("by_owner_threadKey", (q: any) => q.eq("ownerId", args.ownerId).eq("threadKey", args.threadKey))
    .first();
  if (!row) return null;
  if (row.connectedAppId !== undefined || typeof row.archivedAt === "number") return null;
  await requireCommunityConversationAccess(args.ctx, row);
  return row as ThreadLike;
}

async function requireOwnedCloudThread(args: {
  connectedAppId?: string;
  ctx: any;
  ownerId: any;
  threadId: any;
}): Promise<ThreadLike> {
  const row = (await args.ctx.db.get(args.threadId)) as ThreadLike | null;
  if (!row) throw new Error("thread_not_found");
  if (row.connectedAppId !== args.connectedAppId || row.ownerId !== args.ownerId) throw new Error("thread_access_denied");
  await requireCommunityConversationAccess(args.ctx, row);
  return row;
}

async function getRuntimeRunByOwnerRunId(args: {
  ctx: any;
  ownerId: any;
  runId: string;
}): Promise<RuntimeRunLike | null> {
  return (await args.ctx.db
    .query("runtimeRuns")
    .withIndex("by_owner_runId", (q: any) => q.eq("ownerId", args.ownerId).eq("runId", args.runId))
    .first()) as RuntimeRunLike | null;
}

async function getRunningRuntimeRunByThread(args: {
  ctx: any;
  threadId: any;
}): Promise<RuntimeRunLike | null> {
  return (await args.ctx.db
    .query("runtimeRuns")
    .withIndex("by_thread_status_startedAt", (q: any) => q.eq("threadId", args.threadId).eq("status", "running"))
    .order("desc")
    .first()) as RuntimeRunLike | null;
}

function isRuntimeRunStale(args: {
  run: RuntimeRunLike;
  nowMs: number;
}): boolean {
  const lastProgressAt =
    typeof args.run.updatedAt === "number" && Number.isFinite(args.run.updatedAt)
      ? Math.floor(args.run.updatedAt)
      : Math.floor(args.run.startedAt);
  return Math.max(0, args.nowMs - lastProgressAt) >= RUNTIME_RUN_STALE_AFTER_MS;
}

async function finalizeRuntimeRunRecord(args: {
  ctx: any;
  ownerId: any;
  thread: ThreadLike;
  run: RuntimeRunLike;
  status: "running" | "waiting_approval" | "ok" | "error" | "cancelled";
  reason?: string;
  errorCode?: string;
  errorMessage?: string;
  nowMs: number;
  finishedAt?: number;
}): Promise<RuntimeRunLike> {
  const normalizedStatus = normalizeRunStatus(args.status);
  if (normalizedStatus === "running" || normalizedStatus === "waiting_approval") {
    throw new Error("runtime_run_finish_status_invalid");
  }
  const status = normalizedStatus;
  const run = args.run;
  if (run.threadId !== args.thread._id) throw new Error("run_thread_conflict");
  if (run.status !== "running" && run.status !== "waiting_approval") return run;

  const finishedAt =
    typeof args.finishedAt === "number" && Number.isFinite(args.finishedAt) ? Math.floor(args.finishedAt) : args.nowMs;
  const reason = String(args.reason ?? "").trim() || undefined;
  const errorCode = String(args.errorCode ?? "").trim() || undefined;
  const errorMessage = String(args.errorMessage ?? "").trim() || undefined;
  const seq = Math.max(0, Math.floor(run.lastEventSeq ?? 0)) + 1;

  const recentMessages = (await args.ctx.db
    .query("cloudMessages")
    .withIndex("by_thread_seq", (q: any) => q.eq("threadId", args.thread._id))
    .order("desc")
    .take(50)) as CloudMessageLike[];
  const latestRunUserMessage = recentMessages.find(
    (message) => message.runId === run.runId && message.role === "user",
  );
  const runEvents = (await args.ctx.db
    .query("runtimeRunEvents")
    .withIndex("by_owner_run_seq", (q: any) =>
      q.eq("ownerId", args.ownerId).eq("runId", run.runId),
    )
    .collect()) as RuntimeRunEventLike[];
  const workingState = compactThreadWorkingState(
    mergeRuntimeWorkingStateTaskLedger({
      previous: args.thread.workingState,
      current: summarizeRuntimeWorkingStateFromEvents({
        latestUserText: extractThreadMessageText(latestRunUserMessage?.contentJson ?? null),
        runStatus: status,
        runReason: reason,
        runErrorMessage: errorMessage,
        events: runEvents,
        nowMs: args.nowMs,
      }),
    }),
  );

  await args.ctx.db.insert("runtimeRunEvents", {
    ownerId: args.ownerId,
    threadId: args.thread._id,
    runId: run.runId,
    seq,
    eventType: "run_finished",
    eventKey: "run_finished",
    payload: {
      run_id: run.runId,
      status,
      reason: reason ?? null,
      error_code: errorCode ?? null,
      error_message: errorMessage ?? null,
    },
    createdAt: finishedAt,
  });
  await args.ctx.db.patch(run._id, {
    status,
    reason,
    errorCode,
    errorMessage,
    ...(status === "cancelled"
      ? {
          stopRequestedAt: run.stopRequestedAt ?? args.nowMs,
          stopReason: reason ?? errorCode ?? "cancelled",
        }
      : {}),
    finishedAt,
    lastEventSeq: seq,
    updatedAt: args.nowMs,
  });
  await args.ctx.db.patch(args.thread._id, {
    workingState,
    ...(status === "ok" && run.visibility !== "internal_hidden"
      ? {
          latestUserVisibleCompletedRunId: run.runId,
        }
      : null),
    updatedAt: args.nowMs,
  });
  const updated = (await args.ctx.db.get(run._id)) as RuntimeRunLike | null;
  if (!updated) throw new Error("runtime_run_not_found");
  return updated;
}

function deriveTitleFromContent(contentJson: unknown): string | undefined {
  if (typeof contentJson === "string") {
    const text = contentJson.trim().replace(/\s+/g, " ");
    if (!text) return undefined;
    return text.slice(0, 80);
  }
  if (contentJson && typeof contentJson === "object" && !Array.isArray(contentJson)) {
    const record = contentJson as Record<string, unknown>;
    const candidate = typeof record.text === "string" ? record.text : typeof record.content === "string" ? record.content : "";
    const normalized = String(candidate ?? "").trim().replace(/\s+/g, " ");
    if (!normalized) return undefined;
    return normalized.slice(0, 80);
  }
  return undefined;
}

function deriveAutoThreadTitlePatch(args: {
  thread: ThreadLike;
  role: CloudMessageLike["role"];
  contentJson: unknown;
}): Record<string, unknown> {
  if (
    args.role !== "user" ||
    (args.thread.titleSource ?? "auto") !== "auto" ||
    String(args.thread.title ?? "").trim()
  ) {
    return {};
  }
  const title = deriveTitleFromContent(args.contentJson);
  return title ? { title } : {};
}

const getCloudThreadByThreadKeyArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadKey: v.string(),
};

async function getCloudThreadByThreadKeyHandler(ctx: QueryCtx, args: ObjectType<typeof getCloudThreadByThreadKeyArgs>, ownerId: Id<"users">) {
    return await getCloudThreadByThreadKeyInternal({
      ctx,
      ownerId,
      threadKey: normalizeThreadKey(args.threadKey),
    });
}

export const getCloudThreadByThreadKey = query({
  args: getCloudThreadByThreadKeyArgs,
  handler: async (ctx, args) =>
    await getCloudThreadByThreadKeyHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

export const ensureCloudThread = mutation({
  args: {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadKey: v.string(),
    title: v.optional(v.string()),
    titleSource: v.optional(v.union(v.literal("auto"), v.literal("manual"))),
    modelId: v.optional(v.string()),
    communityId: v.optional(v.string()),
    contextVersion: v.optional(v.number()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    const nowMs = args.nowMs ?? Date.now();
    const threadKey = normalizeThreadKey(args.threadKey);
    if (threadKey.startsWith(COMMUNITY_CONVERSATION_PREFIX)) {
      const scoped = await getCloudThreadByThreadKeyInternal({ ctx, ownerId, threadKey });
      if (!scoped) throw new Error("community_conversation_use_scoped_endpoint");
      if (args.communityId && args.communityId !== scoped.communityId) throw new Error("community_conversation_scope_immutable");
      return scoped;
    }
    const existing = await getCloudThreadByThreadKeyInternal({
      ctx,
      ownerId,
      threadKey,
    });
    if (existing) {
      const patch: Record<string, unknown> = { updatedAt: nowMs };
      if (typeof args.modelId === "string" && args.modelId.trim() && existing.modelId !== args.modelId.trim()) {
        patch.modelId = args.modelId.trim();
      }
      if (
        typeof args.contextVersion === "number" &&
        Number.isFinite(args.contextVersion) &&
        (existing.contextVersion ?? 0) < args.contextVersion
      ) {
        patch.contextVersion = Math.floor(args.contextVersion);
      }
      if (Object.keys(patch).length > 1) {
        await ctx.db.patch(existing._id, patch);
      }
      const refreshed = (await ctx.db.get(existing._id)) as ThreadLike | null;
      return refreshed ?? existing;
    }

    const initialCommunityId = await validateThreadCommunityLensAccess({
      ctx,
      communityId: args.communityId,
      userId: ownerId,
    });
    const id = await ctx.db.insert("threads", {
      ownerId,
      threadKey,
      title: normalizeThreadTitle(args.title) ?? "New thread",
      titleSource: args.titleSource ?? "auto",
      communityId: initialCommunityId,
      modelId: String(args.modelId ?? "").trim() || undefined,
      contextVersion:
        typeof args.contextVersion === "number" && Number.isFinite(args.contextVersion)
          ? Math.floor(args.contextVersion)
          : 0,
      lastSeq: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const created = (await ctx.db.get(id)) as ThreadLike | null;
    if (!created) throw new Error("thread_create_failed");
    return created;
  },
});

async function requireWritableCommunityAgentThread(args: {
  ctx: any;
  ownerId: any;
  thread: ThreadLike;
  role: "user" | "assistant" | "system";
}): Promise<void> {
  const threadKey = String(args.thread.threadKey ?? "").trim();
  if (communityConversationScope(args.thread)) {
    await requireCommunityConversationAccess(args.ctx, args.thread);
    const episode = await args.ctx.db.query("memberAgentEpisodes").withIndex("by_thread", (q: any) => q.eq("threadId", args.thread._id)).unique();
    const channel = await args.ctx.db.get(episode.channelId);
    if (episode.status !== "active" || channel.activeEpisodeId !== episode._id || typeof args.thread.archivedAt === "number") throw new Error("member_agent_episode_not_active");
    return;
  }
  if (isReadOnlyLegacyCommunityAgentThreadKey(threadKey)) {
    throw new Error("member_agent_legacy_episode_read_only");
  }
}

async function requireWritableClaimedImageAttachmentThread(args: {
  ctx: any;
  ownerId: any;
  thread: ThreadLike;
}): Promise<void> {
  if (communityConversationScope(args.thread)) {
    await requireWritableCommunityAgentThread({
      ctx: args.ctx,
      ownerId: args.ownerId,
      thread: args.thread,
      role: "user",
    });
    return;
  }
  throw new Error("member_agent_attachment_thread_required");
}

function buildCommunityAgentChannelResponse(args: {
  channel: CommunityAgentChannelLike;
  episode: CommunityAgentEpisodeLike;
  thread: ThreadLike;
  communityId: string | null;
}) {
  const threadKey = String(args.thread.threadKey ?? "").trim();
  if (!threadKey) throw new Error("member_agent_thread_key_missing");
  return {
    channel_id: String(args.channel._id),
    episode_id: String(args.episode._id),
    episode_ordinal: args.episode.ordinal,
    thread_id: String(args.thread._id),
    thread_key: threadKey,
    community_id: args.communityId,
    model_id: DEFAULT_ACTIVE_MODEL_ID,
    context_version: normalizeContextVersion(args.thread.contextVersion),
  };
}

// The web dock and an explicitly authorized Mac share only the active community episode.
const ensureCommunityAgentConversationArgs = { communityId: v.id("communities") };

export async function activeCommunityConversation(ctx: QueryCtx, communityId: Id<"communities">, ownerId: Id<"users">) {
  await requireCommunityChatAccess({ ctx, communityId, userId: ownerId });
  const channel = await ctx.db.query("memberAgentChannels")
    .withIndex("by_owner_scope_community", q => q.eq("ownerId", ownerId).eq("scopeKey", "community").eq("communityId", communityId))
    .unique();
  if (!channel) return null;
  const episode = channel.activeEpisodeId ? await ctx.db.get(channel.activeEpisodeId) : null;
  if (!episode || episode.channelId !== channel._id || episode.status !== "active") throw new Error("member_agent_active_episode_invalid");
  const thread = await ctx.db.get(episode.threadId);
  if (!thread || thread.connectedAppId !== undefined || thread.ownerId !== ownerId || thread.archivedAt !== undefined ||
      thread.communityId !== communityId || thread.threadKey !== buildCommunityConversationThreadKey(communityId, episode.ordinal)) {
    throw new Error("community_conversation_scope_mismatch");
  }
  return { channel, episode, thread };
}

export async function ensureCommunityAgentConversationHandler(ctx: MutationCtx, args: ObjectType<typeof ensureCommunityAgentConversationArgs>, ownerId: Id<"users">) {
    const active = await activeCommunityConversation(ctx, args.communityId, ownerId);
    if (active) return buildCommunityAgentChannelResponse({ ...active, communityId: args.communityId });
    const now = Date.now();
    const threadKey = buildCommunityConversationThreadKey(args.communityId, 1);
    const collision = await ctx.db.query("threads").withIndex("by_owner_threadKey", q => q.eq("ownerId", ownerId).eq("threadKey", threadKey)).first();
    if (collision) throw new Error("member_agent_episode_thread_collision");
    const threadId = await ctx.db.insert("threads", { ownerId, communityId: args.communityId, threadKey, titleSource: "auto", modelId: DEFAULT_ACTIVE_MODEL_ID, contextVersion: 0, lastSeq: 0, createdAt: now, updatedAt: now });
    const channelId = await ctx.db.insert("memberAgentChannels", { ownerId, communityId: args.communityId, scopeKey: "community", nextOrdinal: 2, createdAt: now, updatedAt: now });
    const episodeId = await ctx.db.insert("memberAgentEpisodes", { channelId, threadId, ordinal: 1, status: "active", startedAt: now, createdAt: now, updatedAt: now });
    await ctx.db.patch(channelId, { activeEpisodeId: episodeId });
    return buildCommunityAgentChannelResponse({ channel: (await ctx.db.get(channelId))!, episode: (await ctx.db.get(episodeId))!, thread: (await ctx.db.get(threadId))!, communityId: args.communityId });
}

export const ensureCommunityAgentConversation = mutation({
  args: ensureCommunityAgentConversationArgs,
  handler: async (ctx, args) => await ensureCommunityAgentConversationHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({ ctx })),
});

// For a turn from a community front end: the member was authenticated by the
// front end's session, which has no Convex identity.
export const ensureCommunityAgentConversationForTrustedUserInternal = internalMutation({
  args: { ...ensureCommunityAgentConversationArgs, trustedUserId: v.id("users") },
  handler: async (ctx, { trustedUserId, ...args }) => await ensureCommunityAgentConversationHandler(ctx, args, trustedUserId),
});

export const startNewCommunityAgentConversation = mutation({
  args: { communityId: v.id("communities"), expectedActiveEpisodeId: v.id("memberAgentEpisodes") },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({ ctx });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId: ownerId });
    const channel = await ctx.db.query("memberAgentChannels")
      .withIndex("by_owner_scope_community", q => q.eq("ownerId", ownerId).eq("scopeKey", "community").eq("communityId", args.communityId)).unique();
    if (!channel || channel.activeEpisodeId !== args.expectedActiveEpisodeId) throw new Error("member_agent_active_episode_changed");
    const previous = await ctx.db.get(args.expectedActiveEpisodeId);
    if (!previous || previous.channelId !== channel._id || previous.status !== "active") throw new Error("member_agent_active_episode_invalid");
    await requireOwnedCloudThread({ ctx, ownerId, threadId: previous.threadId });
    if (await getRunningRuntimeRunByThread({ ctx, threadId: previous.threadId })) throw new Error("community_conversation_turn_running");
    const ordinal = channel.nextOrdinal;
    if (ordinal !== previous.ordinal + 1) throw new Error("community_conversation_identity_invalid");
    const threadKey = buildCommunityConversationThreadKey(args.communityId, ordinal);
    if (await ctx.db.query("threads").withIndex("by_owner_threadKey", q => q.eq("ownerId", ownerId).eq("threadKey", threadKey)).first()) throw new Error("member_agent_episode_thread_collision");
    const now = Date.now();
    const threadId = await ctx.db.insert("threads", { ownerId, communityId: args.communityId, threadKey, titleSource: "auto", modelId: DEFAULT_ACTIVE_MODEL_ID, contextVersion: 0, lastSeq: 0, createdAt: now, updatedAt: now });
    const episodeId = await ctx.db.insert("memberAgentEpisodes", { channelId: channel._id, threadId, ordinal, status: "active", startedAt: now, createdAt: now, updatedAt: now });
    await ctx.db.patch(previous._id, { status: "closed", closedAt: now, updatedAt: now });
    await ctx.db.patch(channel._id, { activeEpisodeId: episodeId, nextOrdinal: ordinal + 1, updatedAt: now });
    return buildCommunityAgentChannelResponse({ channel: (await ctx.db.get(channel._id))!, episode: (await ctx.db.get(episodeId))!, thread: (await ctx.db.get(threadId))!, communityId: args.communityId });
  },
});

const listNewestCloudThreadMessagesArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    beforeSeq: v.optional(v.union(v.number(), v.null())),
    limit: v.optional(v.number()),
};

async function listNewestCloudThreadMessagesHandler(ctx: QueryCtx, args: ObjectType<typeof listNewestCloudThreadMessagesArgs>, ownerId: Id<"users">) {
    await requireOwnedCloudThread({
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(args.limit ?? 200)));
    const beforeSeq =
      typeof args.beforeSeq === "number" && Number.isFinite(args.beforeSeq)
        ? Math.max(0, Math.floor(args.beforeSeq))
        : null;
    const newestFirst = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_thread_seq", (q) =>
        beforeSeq === null
          ? q.eq("threadId", args.threadId)
          : q.eq("threadId", args.threadId).lt("seq", beforeSeq),
      )
      .order("desc")
      .take(safeLimit)) as CloudMessageLike[];
    const chronological = newestFirst.slice().reverse();
    return await Promise.all(
      chronological.map(async (row) => ({
        ...row,
        contentJson: await mapCloudMessageContentJsonForRead(ctx, row.ownerId, row.threadId, row.contentJson),
      })),
    );
}

export const listNewestCloudThreadMessages = query({
  args: listNewestCloudThreadMessagesArgs,
  handler: async (ctx, args) =>
    await listNewestCloudThreadMessagesHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

export const listCommunityAgentRuntimeMessagesInternal = internalQuery({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    expectedUserMessageKey: v.string(),
    beforeSeq: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const thread = (await ctx.db.get(args.threadId)) as ThreadLike | null;
    if (!thread || thread.connectedAppId !== undefined || thread.ownerId !== args.ownerId || typeof thread.archivedAt === "number") {
      throw new Error("member_agent_thread_not_found");
    }
    if (communityConversationScope(thread)) await requireWritableCommunityAgentThread({ ctx, ownerId: args.ownerId, thread, role: "user" });
    const expectedUserMessageKey = String(args.expectedUserMessageKey ?? "").trim();
    if (!expectedUserMessageKey) throw new Error("member_agent_user_message_key_required");
    const expected = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_owner_messageKey", (q) =>
        q.eq("ownerId", args.ownerId).eq("messageKey", expectedUserMessageKey),
      )
      .first()) as CloudMessageLike | null;
    if (!expected || expected.threadId !== thread._id) {
      throw new Error("member_agent_user_message_not_found");
    }
    if (expected.role !== "user") throw new Error("member_agent_expected_message_not_user");

    const beforeSeq = Number.isFinite(args.beforeSeq)
      ? Math.min(expected.seq, Math.floor(Number(args.beforeSeq)))
      : null;
    const pageWithLookahead = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_thread_seq", (q) => {
        const threadRange = q.eq("threadId", thread._id);
        return beforeSeq === null
          ? threadRange.lte("seq", expected.seq)
          : threadRange.lt("seq", beforeSeq);
      })
      .order("desc")
      .take(COMMUNITY_AGENT_CONTEXT_PAGE_SIZE + 1)) as CloudMessageLike[];
    const newestFirst = pageWithLookahead.slice(
      0,
      COMMUNITY_AGENT_CONTEXT_PAGE_SIZE,
    );
    const rows = await Promise.all(
      newestFirst.map(async (row) => ({
        messageKey: row.messageKey,
        seq: row.seq,
        role: row.role,
        contentJson:
          row.messageKey === expectedUserMessageKey
            ? await mapCloudMessageContentJsonForRead(ctx, row.ownerId, row.threadId, row.contentJson)
            : row.contentJson,
      })),
    );
    return {
      expectedUserSeq: expected.seq,
      rows,
      hasMore: pageWithLookahead.length > COMMUNITY_AGENT_CONTEXT_PAGE_SIZE,
      nextBeforeSeq:
        rows.length > 0 ? Math.min(...rows.map((row) => row.seq)) : null,
    };
  },
});

export const prepareCloudCommunityAgentAttachmentUploadInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    messageKey: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId: args.ownerId,
      threadId: args.threadId,
    });
    await requireWritableClaimedImageAttachmentThread({
      ctx,
      ownerId: args.ownerId,
      thread,
    });
    return await prepareCloudCommunityAgentAttachmentUploadCore({
      ctx,
      ownerId: args.ownerId,
      threadId: thread._id,
      messageKey: args.messageKey,
    });
  },
});

export const claimStoredCloudCommunityAgentAttachmentInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    storageId: v.id("_storage"),
    ticketKey: v.string(),
    messageKey: v.string(),
    name: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId: args.ownerId,
      threadId: args.threadId,
    });
    await requireWritableClaimedImageAttachmentThread({
      ctx,
      ownerId: args.ownerId,
      thread,
    });
    return await claimStoredCloudCommunityAgentAttachmentCore({
      ctx,
      ownerId: args.ownerId,
      threadId: thread._id,
      storageId: args.storageId,
      ticketKey: args.ticketKey,
      messageKey: args.messageKey,
      name: args.name,
      width: args.width,
      height: args.height,
    });
  },
});

export const cancelCloudCommunityAgentAttachmentUploadInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    ticketKey: v.string(),
  },
  handler: async (ctx, args) => {
    const ticket = (await ctx.db
      .query("cloudThreadAttachmentUploadTickets")
      .withIndex("by_owner_ticketKey", (q) =>
        q.eq("ownerId", args.ownerId).eq("ticketKey", String(args.ticketKey ?? "").trim()),
      )
      .unique()) as CloudThreadAttachmentUploadTicketLike | null;
    if (!ticket || ticket.claimedAt) return { deleted: false };
    await ctx.db.delete(ticket._id);
    return { deleted: true };
  },
});

export const cleanupCloudMemberAgentAttachmentUploadTicket = internalMutation({
  args: {
    ticketId: v.id("cloudThreadAttachmentUploadTickets"),
  },
  handler: async (ctx, args) => {
    const ticket = (await ctx.db.get(args.ticketId)) as CloudThreadAttachmentUploadTicketLike | null;
    if (!ticket || ticket.expiresAt > Date.now()) return { deleted: false };
    await ctx.db.delete(ticket._id);
    return { deleted: true };
  },
});

export const cleanupPendingCloudThreadAttachment = internalMutation({
  args: {
    attachmentId: v.id("cloudThreadAttachments"),
  },
  handler: async (ctx, args) => {
    const attachment = (await ctx.db.get(args.attachmentId)) as CloudThreadAttachmentClaimLike | null;
    if (!attachment || attachment.status !== "pending") return { deleted: false };
    if (attachment.createdAt > Date.now() - COMMUNITY_AGENT_ATTACHMENT_PENDING_TTL_MS) {
      return { deleted: false };
    }
    await deleteCloudStorageObjectIfPresent(ctx, attachment.storageId);
    await ctx.db.delete(attachment._id);
    return { deleted: true };
  },
});

const getCloudThreadMessageByOwnerMessageKeyArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    messageKey: v.string(),
    threadId: v.optional(v.id("threads")),
};

async function getCloudThreadMessageByOwnerMessageKeyHandler(ctx: QueryCtx, args: ObjectType<typeof getCloudThreadMessageByOwnerMessageKeyArgs>, ownerId: Id<"users">) {
    const messageKey = String(args.messageKey ?? "").trim();
    if (!messageKey) return null;
    const row = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_owner_messageKey", (q) => q.eq("ownerId", ownerId).eq("messageKey", messageKey))
      .first()) as CloudMessageLike | null;
    if (!row || row.connectedAppId !== undefined) return null;
    if (args.threadId && row.threadId !== args.threadId) return null;
    await requireOwnedCloudThread({ ctx, ownerId, threadId: row.threadId });
    return row;
}

export const getCloudThreadMessageByOwnerMessageKey = internalQuery({
  args: getCloudThreadMessageByOwnerMessageKeyArgs,
  handler: async (ctx, args) =>
    await getCloudThreadMessageByOwnerMessageKeyHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

const addCloudThreadMessageArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    messageKey: v.optional(v.string()),
    seq: v.optional(v.number()),
    role: v.union(v.literal("user"), v.literal("assistant"), v.literal("system")),
    contentJson: v.any(),
    engineId: v.optional(v.string()),
    modelId: v.optional(v.string()),
    runId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    nowMs: v.optional(v.number()),
};

async function addCloudThreadMessageHandler(ctx: MutationCtx, args: ObjectType<typeof addCloudThreadMessageArgs>, ownerId: Id<"users">) {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId,
      threadId: args.threadId,
    });

    const explicitSeq =
      typeof args.seq === "number" && Number.isFinite(args.seq) && args.seq > 0
        ? Math.floor(args.seq)
        : null;
    const seq = explicitSeq ?? Math.max(0, Math.floor((thread.lastSeq ?? 0) + 1));
    const explicitMessageKey = String(args.messageKey ?? "").trim();
    const messageKey = explicitMessageKey || `${String(thread._id)}:${seq}`;

    if (explicitMessageKey) {
      const existingByMessageKey = (await ctx.db
        .query("cloudMessages")
        .withIndex("by_owner_messageKey", (q) => q.eq("ownerId", ownerId).eq("messageKey", explicitMessageKey))
        .first()) as CloudMessageLike | null;
      if (existingByMessageKey) {
        if (existingByMessageKey.threadId !== thread._id) {
          throw new Error("message_key_conflict");
        }
        return existingByMessageKey;
      }
    }

    await requireWritableCommunityAgentThread({
      ctx,
      ownerId,
      thread,
      role: args.role,
    });
    const normalizedContentJson = await normalizeCommunityAgentMessageContent({
      ctx,
      ownerId,
      thread,
      messageKey,
      role: args.role,
      contentJson: args.contentJson,
    });

    const existingBySeq = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_thread_seq", (q) => q.eq("threadId", thread._id).eq("seq", seq))
      .first()) as CloudMessageLike | null;
    if (existingBySeq) {
      return existingBySeq;
    }

    const createdAt =
      typeof args.createdAt === "number" && Number.isFinite(args.createdAt) ? Math.floor(args.createdAt) : nowMs;
    const id = await ctx.db.insert("cloudMessages", {
      ownerId,
      threadId: thread._id,
      messageKey,
      seq,
      role: args.role,
      contentJson: normalizedContentJson,
      engineId: String(args.engineId ?? "").trim() || undefined,
      modelId: String(args.modelId ?? "").trim() || undefined,
      runId: String(args.runId ?? "").trim() || undefined,
      createdAt,
    });
    await attachCommunityAgentClaimsToMessage({
      ctx,
      ownerId,
      threadId: thread._id,
      messageId: id,
      messageKey,
      contentJson: normalizedContentJson,
    });

    const nextLastSeq = Math.max(0, Math.floor(Math.max(thread.lastSeq ?? 0, seq)));
    const patch: Record<string, unknown> = {
      updatedAt: nowMs,
      lastSeq: nextLastSeq,
      ...deriveAutoThreadTitlePatch({
        thread,
        role: args.role,
        contentJson: normalizedContentJson,
      }),
    };
    await ctx.db.patch(thread._id, patch);

    // Keep the member's community agent channel activity timestamp fresh on
    // user messages only (never assistant/proactive deliveries) so community
    // heartbeats reflect real private member participation.
    if (args.role === "user" && thread.communityId) {
      const normalizedCommunityId = ctx.db.normalizeId("communities", String(thread.communityId));
      if (normalizedCommunityId) {
        const channel = await ctx.db
          .query("memberAgentChannels")
          .withIndex("by_owner_scope_community", (q: any) =>
            q.eq("ownerId", ownerId).eq("scopeKey", "community").eq("communityId", normalizedCommunityId),
          )
          .unique();
        if (channel) {
          await ctx.db.patch(channel._id, { updatedAt: nowMs });
        }
        await wakePausedCommunityHeartbeatIfNeeded(ctx, normalizedCommunityId, nowMs);
      }
    }

    const created = (await ctx.db.get(id)) as CloudMessageLike | null;
    if (!created) throw new Error("message_create_failed");
    return created;
}

export const addCloudThreadMessage = mutation({
  args: addCloudThreadMessageArgs,
  handler: async (ctx, args) =>
    await addCloudThreadMessageHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

// For a turn from a community front end: the owner was authenticated by the
// front end's session, which has no Convex identity.
export const addCloudThreadMessageForTrustedOwnerInternal = internalMutation({
  args: { ...addCloudThreadMessageArgs, trustedOwnerId: v.id("users") },
  handler: async (ctx, { trustedOwnerId, ...args }) => await addCloudThreadMessageHandler(ctx, args, trustedOwnerId),
});

// Atomic delivery into a member's private community Agent conversation from
// server-side mutations (e.g. proactive member coach approval or auto-send).
export async function deliverAssistantMessageToMemberCommunityThread(
  ctx: MutationCtx,
  args: {
    communityId: Id<"communities">;
    memberUserId: Id<"users">;
    messageKey: string;
    contentJson: unknown;
  },
): Promise<{ threadId: string }> {
  const conversation = await ensureCommunityAgentConversationHandler(
    ctx,
    { communityId: args.communityId },
    args.memberUserId,
  );
  await addCloudThreadMessageHandler(
    ctx,
    {
      threadId: conversation.thread_id as Id<"threads">,
      messageKey: args.messageKey,
      role: "assistant",
      contentJson: args.contentJson,
    },
    args.memberUserId,
  );
  return { threadId: conversation.thread_id };
}

// Carry a member's completed Day-0 onboarding conversation cleanly into their
// private 1:1 community Guide thread using community-namespaced idempotency keys.
export async function deliverOnboardingExchangeToMemberCommunityThread(
  ctx: MutationCtx,
  args: {
    communityId: Id<"communities">;
    memberUserId: Id<"users">;
    activationSequence: number;
    messages: Array<{ role: "assistant" | "user"; text: string }>;
  },
): Promise<{ threadId: string; deliveredCount: number }> {
  const cleaned = args.messages
    .map((m) => ({
      role: m.role,
      text: String(m.text ?? "").trim().slice(0, 1200),
    }))
    .filter((m) => m.text.length > 0)
    .slice(-8);
  if (cleaned.length === 0) {
    return { threadId: "", deliveredCount: 0 };
  }
  const conversation = await ensureCommunityAgentConversationHandler(
    ctx,
    { communityId: args.communityId },
    args.memberUserId,
  );
  const nowMs = Date.now();
  const baseCreatedAt = nowMs - cleaned.length;
  for (let i = 0; i < cleaned.length; i += 1) {
    const entry = cleaned[i]!;
    await addCloudThreadMessageHandler(
      ctx,
      {
        threadId: conversation.thread_id as Id<"threads">,
        messageKey: `onboarding_welcome:${String(args.communityId)}:act:${args.activationSequence}:${i}`,
        role: entry.role,
        contentJson: { text: entry.text },
        createdAt: baseCreatedAt + i,
        nowMs: baseCreatedAt + i,
      },
      args.memberUserId,
    );
  }
  return { threadId: conversation.thread_id, deliveredCount: cleaned.length };
}

const upsertCloudThreadMessageByMessageKeyArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    messageKey: v.string(),
    role: v.union(v.literal("user"), v.literal("assistant"), v.literal("system")),
    contentJson: v.any(),
    engineId: v.optional(v.string()),
    modelId: v.optional(v.string()),
    runId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    nowMs: v.optional(v.number()),
};

async function upsertCloudThreadMessageByMessageKeyHandler(ctx: MutationCtx, args: ObjectType<typeof upsertCloudThreadMessageByMessageKeyArgs>, ownerId: Id<"users">, connectedAppId?: string) {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      connectedAppId,
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    const messageKey = String(args.messageKey ?? "").trim();
    if (!messageKey) throw new Error("message_key_required");

    await requireWritableCommunityAgentThread({
      ctx,
      ownerId,
      thread,
      role: args.role,
    });
    const normalizedContentJson = await normalizeCommunityAgentMessageContent({
      ctx,
      ownerId,
      thread,
      messageKey,
      role: args.role,
      contentJson: args.contentJson,
    });

    const existing = (await ctx.db
      .query("cloudMessages")
      .withIndex("by_owner_messageKey", (q) =>
        q.eq("ownerId", ownerId).eq("messageKey", messageKey),
      )
      .first()) as CloudMessageLike | null;

    if (existing) {
      if (existing.threadId !== thread._id) {
        throw new Error("message_key_conflict");
      }
      await ctx.db.patch(existing._id, {
        role: args.role,
        contentJson: normalizedContentJson,
        engineId: String(args.engineId ?? "").trim() || undefined,
        modelId: String(args.modelId ?? "").trim() || undefined,
        runId: String(args.runId ?? "").trim() || undefined,
      });
      await deleteCommunityAgentClaimsForMessage({
        ctx,
        ownerId,
        threadId: thread._id,
        messageKey,
        exceptStorageIds: new Set(listStoredCloudMessageStorageIds(normalizedContentJson)),
      });
      await attachCommunityAgentClaimsToMessage({
        ctx,
        ownerId,
        threadId: thread._id,
        messageId: existing._id,
        messageKey,
        contentJson: normalizedContentJson,
      });
      await ctx.db.patch(thread._id, {
        updatedAt: nowMs,
        lastSeq: Math.max(0, Math.floor(Math.max(thread.lastSeq ?? 0, existing.seq ?? 0))),
        ...deriveAutoThreadTitlePatch({
          thread,
          role: args.role,
          contentJson: normalizedContentJson,
        }),
      });
      const updated = (await ctx.db.get(existing._id)) as CloudMessageLike | null;
      if (!updated) throw new Error("message_update_failed");
      return updated;
    }

    const seq = Math.max(0, Math.floor((thread.lastSeq ?? 0) + 1));
    const createdAt =
      typeof args.createdAt === "number" && Number.isFinite(args.createdAt)
        ? Math.floor(args.createdAt)
        : nowMs;
    const id = await ctx.db.insert("cloudMessages", {
      connectedAppId,
      ownerId,
      threadId: thread._id,
      messageKey,
      seq,
      role: args.role,
      contentJson: normalizedContentJson,
      engineId: String(args.engineId ?? "").trim() || undefined,
      modelId: String(args.modelId ?? "").trim() || undefined,
      runId: String(args.runId ?? "").trim() || undefined,
      createdAt,
    });
    await attachCommunityAgentClaimsToMessage({
      ctx,
      ownerId,
      threadId: thread._id,
      messageId: id,
      messageKey,
      contentJson: normalizedContentJson,
    });
    await ctx.db.patch(thread._id, {
      updatedAt: nowMs,
      lastSeq: Math.max(0, Math.floor(Math.max(thread.lastSeq ?? 0, seq))),
      ...deriveAutoThreadTitlePatch({
        thread,
        role: args.role,
        contentJson: normalizedContentJson,
      }),
    });
    const created = (await ctx.db.get(id)) as CloudMessageLike | null;
    if (!created) throw new Error("message_create_failed");
    return created;
}

export const deleteCloudThreadMessage = mutation({
  args: {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    messageId: v.optional(v.id("cloudMessages")),
    messageKey: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    await requireWritableCommunityAgentThread({
      ctx,
      ownerId,
      thread,
      role: "user",
    });

    let message: CloudMessageLike | null = null;
    if (args.messageId) {
      const found = (await ctx.db.get(args.messageId)) as CloudMessageLike | null;
      if (found && found.ownerId === ownerId && found.threadId === thread._id) {
        message = found;
      }
    } else {
      const messageKey = String(args.messageKey ?? "").trim();
      if (!messageKey) throw new Error("message_identifier_required");
      const found = (await ctx.db
        .query("cloudMessages")
        .withIndex("by_owner_messageKey", (q) => q.eq("ownerId", ownerId).eq("messageKey", messageKey))
        .first()) as CloudMessageLike | null;
      if (found?.threadId === thread._id) {
        message = found;
      }
    }

    if (!message) {
      return { ok: true, deleted: false };
    }

    await deleteCommunityAgentClaimsForMessage({
      ctx,
      ownerId,
      threadId: thread._id,
      messageKey: message.messageKey,
    });
    await ctx.db.delete(message._id);
    // Keep thread.lastSeq monotonic so deleting the newest message never causes
    // future message inserts to collide with a recycled sequence number.
    await ctx.db.patch(thread._id, {
      updatedAt: nowMs,
    });
    return { ok: true, deleted: true };
  },
});

export const getCloudRuntimeRunByOwnerRunId = query({
  args: {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    runId: v.string(),
    threadId: v.optional(v.id("threads")),
  },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    const runId = normalizeRunId(args.runId);
    const row = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId,
      runId,
    });
    if (!row || row.connectedAppId !== undefined) return null;
    if (args.threadId && row.threadId !== args.threadId) return null;
    return row;
  },
});

export const getRuntimeRunByOwnerRunIdInternal = internalQuery({
  args: {
    ownerId: v.id("users"),
    runId: v.string(),
  },
  handler: async (ctx, args) => {
    const runId = normalizeRunId(args.runId);
    return await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
  },
});

export const getUserByAuthSubjectInternal = internalQuery({
  args: {
    authSubject: v.string(),
  },
  handler: async (ctx, args) => {
    const authSubject = String(args.authSubject ?? "").trim();
    if (!authSubject) return null;
    return await ctx.db
      .query("users")
      .withIndex("by_authSubject", (q: any) => q.eq("authSubject", authSubject))
      .first();
  },
});

export const listRuntimeRunEventsByOwnerRunIdInternal = internalQuery({
  args: {
    ownerId: v.id("users"),
    runId: v.string(),
  },
  handler: async (ctx, args) => {
    const runId = normalizeRunId(args.runId);
    const rows = (await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_seq", (q: any) => q.eq("ownerId", args.ownerId).eq("runId", runId))
      .collect()) as RuntimeRunEventLike[];
    return rows.sort((a, b) => a.seq - b.seq);
  },
});

export const getRuntimeRunEventByKeyInternal = internalQuery({
  args: {
    ownerId: v.id("users"),
    runId: v.string(),
    eventKey: v.string(),
  },
  handler: async (ctx, args) => {
    const runId = normalizeRunId(args.runId);
    const eventKey = String(args.eventKey ?? "").trim();
    if (!eventKey) return null;
    return (await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", eventKey),
      )
      .first()) as RuntimeRunEventLike | null;
  },
});

export const listRecentRuntimeToolFinishedEventsByOwnerThreadIdInternal = internalQuery({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    currentRunId: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const safeLimit = Math.max(1, Math.min(80, Math.floor(args.limit ?? 40)));
    const currentRunId = String(args.currentRunId ?? "").trim();
    const runs = (await ctx.db
      .query("runtimeRuns")
      .withIndex("by_thread_startedAt", (q: any) => q.eq("threadId", args.threadId))
      .order("desc")
      .take(6)) as RuntimeRunLike[];
    const candidateRunIds = [
      currentRunId,
      ...runs
        .filter((run) => run.ownerId === args.ownerId)
        .map((run) => run.runId),
    ].filter((runId): runId is string => Boolean(runId));
    const uniqueRunIds = Array.from(new Set(candidateRunIds)).slice(0, 6);
    const events: RuntimeRunEventLike[] = [];
    for (const runId of uniqueRunIds) {
      const rows = (await ctx.db
        .query("runtimeRunEvents")
        .withIndex("by_owner_run_seq", (q: any) =>
          q.eq("ownerId", args.ownerId).eq("runId", runId),
        )
        .collect()) as RuntimeRunEventLike[];
      for (const row of rows) {
        if (row.threadId !== args.threadId) continue;
        if (row.eventType !== "tool_call_finished") continue;
        events.push(row);
      }
    }
    return events
      .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq)
      .slice(0, safeLimit)
      .map((row) => ({
        eventType: row.eventType,
        payload: row.payload,
        createdAt: row.createdAt,
      }));
  },
});

const ensureCloudRuntimeRunStartedArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    runId: v.string(),
    lane: v.optional(v.string()),
    visibility: v.optional(v.union(v.literal("user_visible"), v.literal("internal_hidden"))),
    internalFollowupKind: v.optional(v.string()),
    communityId: v.optional(v.id("communities")),
    communityContextVersion: v.optional(v.number()),
    modelId: v.optional(v.string()),
    engineId: v.optional(v.string()),
    runtimeEngineRequested: v.optional(v.string()),
    runtimeEngineResolved: v.optional(v.string()),
    runtimeEngineSource: v.optional(v.string()),
    executionMode: v.optional(v.string()),
    contractName: v.optional(v.string()),
    contractVersion: v.optional(v.string()),
    harnessProfile: v.optional(v.string()),
    harnessProfileSource: v.optional(v.string()),
    capabilityFamilies: v.optional(v.array(v.string())),
    latestUserText: v.optional(v.string()),
    startedAt: v.optional(v.number()),
    nowMs: v.optional(v.number()),
};

async function ensureCloudRuntimeRunStartedHandler(ctx: MutationCtx, args: ObjectType<typeof ensureCloudRuntimeRunStartedArgs>, ownerId: Id<"users">) {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const existing = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId,
      runId,
    });
    if (existing) {
      if (existing.threadId !== thread._id) throw new Error("run_thread_conflict");
      assertRuntimeRunMatchesRequestedCommunityLens({
        run: existing,
        requestedCommunityId: args.communityId,
        requestedContextVersion: args.communityContextVersion,
      });
      return existing;
    }

    const runtimeCommunityLens = await resolveRuntimeRunCanonicalCommunityLens({
      ctx,
      thread,
      ownerId,
      requestedCommunityId: args.communityId,
      requestedContextVersion: args.communityContextVersion,
    });

    let runningRun = await getRunningRuntimeRunByThread({
      ctx,
      threadId: thread._id,
    });
    if (runningRun && runningRun.runId !== runId && isRuntimeRunStale({ run: runningRun, nowMs })) {
      await finalizeRuntimeRunRecord({
        ctx,
        ownerId,
        thread,
        run: runningRun,
        status: "error",
        reason: "stale_run_reconciled",
        errorCode: "stale_run_reconciled",
        errorMessage: "Previous run lost liveness and was reconciled before starting a new turn.",
        nowMs,
        finishedAt: nowMs,
      });
      runningRun = await getRunningRuntimeRunByThread({
        ctx,
        threadId: thread._id,
      });
    }
    if (runningRun) {
      if (runningRun.runId === runId) return runningRun;
      throw new Error("thread_run_in_progress");
    }

    // Supersede any older run parked awaiting approval when the user starts a fresh turn.
    const parkedRuns = (await ctx.db
      .query("runtimeRuns")
      .withIndex("by_thread_status_startedAt", (q: any) =>
        q.eq("threadId", thread._id).eq("status", "waiting_approval"),
      )
      .take(10)) as RuntimeRunLike[];
    for (const parkedRun of parkedRuns) {
      if (parkedRun.runId === runId) continue;
      await finalizeRuntimeRunRecord({
        ctx,
        ownerId,
        thread,
        run: parkedRun,
        status: "cancelled",
        reason: "superseded_by_new_turn",
        errorCode: "superseded_by_new_turn",
        errorMessage: "Superseded by a newer turn before approval was answered.",
        nowMs,
        finishedAt: nowMs,
      });
      await ctx.db.patch(parkedRun._id, {
        parkedQuestionId: undefined,
        parkedAt: undefined,
      });
    }

    const startedAt =
      typeof args.startedAt === "number" && Number.isFinite(args.startedAt) ? Math.floor(args.startedAt) : nowMs;
    const lane = normalizeRunLane(args.lane);
    const visibility = args.visibility === "internal_hidden" ? "internal_hidden" : "user_visible";
    const internalFollowupKind = String(args.internalFollowupKind ?? "").trim() || undefined;
    const requestedExecutionMode = String(args.executionMode ?? "").trim();
    if (requestedExecutionMode && requestedExecutionMode !== "agentic") {
      throw new Error("unsupported_execution_mode");
    }
    const executionMode = "agentic";
    const contractName = String(args.contractName ?? "").trim() || "canonical_cloud_run_v1";
    const contractVersion = String(args.contractVersion ?? "").trim() || "v1";
    const modelId = String(args.modelId ?? "").trim() || undefined;
    const engineId = String(args.engineId ?? "").trim() || undefined;
    const runtimeEngineRequested =
      String(args.runtimeEngineRequested ?? "").trim() || undefined;
    const runtimeEngineResolved =
      String(args.runtimeEngineResolved ?? "").trim() || undefined;
    const runtimeEngineSource =
      String(args.runtimeEngineSource ?? "").trim() || undefined;
    const communityId = runtimeCommunityLens.communityId;
    const communityContextVersion = runtimeCommunityLens.communityContextVersion;
    const harnessProfile = String(args.harnessProfile ?? "").trim() || undefined;
    const harnessProfileSource = String(args.harnessProfileSource ?? "").trim() || undefined;
    const capabilityFamilies = Array.isArray(args.capabilityFamilies)
      ? args.capabilityFamilies
          .map((value) => String(value ?? "").trim())
          .filter((value, index, list) => value.length > 0 && list.indexOf(value) === index)
      : undefined;
    const startedWorkingState =
      visibility === "internal_hidden"
        ? null
        : buildRunStartedWorkingState({
            previous: thread.workingState,
            latestUserText: args.latestUserText,
            nowMs,
          });

    const id = await ctx.db.insert("runtimeRuns", {
      ownerId,
      threadId: thread._id,
      runId,
      lane,
      visibility,
      internalFollowupKind,
      communityId,
      communityContextVersion,
      modelId,
      engineId,
      executionMode,
      contractName,
      contractVersion,
      harnessProfile,
      harnessProfileSource,
      capabilityFamilies,
      status: "running",
      lastEventSeq: 1,
      startedAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await ctx.db.insert("runtimeRunEvents", {
      ownerId,
      threadId: thread._id,
      runId,
      seq: 1,
      eventType: "run_started",
      eventKey: "run_started",
      payload: {
        run_id: runId,
        lane,
        visibility,
        internal_followup_kind: internalFollowupKind ?? null,
        community_id: communityId ?? null,
        community_context_version: communityContextVersion ?? null,
        model_id: modelId ?? null,
        engine_id: engineId ?? null,
        runtime_engine_requested: runtimeEngineRequested ?? null,
        runtime_engine_resolved: runtimeEngineResolved ?? null,
        runtime_engine_source: runtimeEngineSource ?? null,
        execution_mode: executionMode,
        contract_name: contractName,
        contract_version: contractVersion,
        harness_profile: harnessProfile ?? null,
        harness_profile_source: harnessProfileSource ?? null,
        capability_families: capabilityFamilies ?? [],
      },
      createdAt: startedAt,
    });
    if (startedWorkingState) {
      await ctx.db.patch(thread._id, {
        workingState: startedWorkingState,
        updatedAt: nowMs,
      });
    }

    const created = (await ctx.db.get(id)) as RuntimeRunLike | null;
    if (!created) throw new Error("runtime_run_create_failed");
    return created;
}

export const ensureCloudRuntimeRunStarted = internalMutation({
  args: ensureCloudRuntimeRunStartedArgs,
  handler: async (ctx, args) =>
    await ensureCloudRuntimeRunStartedHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

const appendCloudRuntimeRunEventArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    runId: v.string(),
    eventType: v.string(),
    eventKey: v.optional(v.string()),
    payload: v.any(),
    createdAt: v.optional(v.number()),
    nowMs: v.optional(v.number()),
};

async function appendCloudRuntimeRunEventHandler(
  ctx: MutationCtx,
  args: ObjectType<typeof appendCloudRuntimeRunEventArgs>,
  ownerId: Id<"users">,
  options?: { connectedAppId?: string; allowCancelledRun?: boolean; allowWaitingApprovalRun?: boolean },
) {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      connectedAppId: options?.connectedAppId,
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId,
      runId,
    });
    if (!run) throw new Error("runtime_run_not_found");
    if (run.threadId !== thread._id) throw new Error("run_thread_conflict");

    const eventType = String(args.eventType ?? "").trim();
    if (!eventType) throw new Error("runtime_event_type_required");
    const eventKey = String(args.eventKey ?? "").trim() || undefined;
    if (eventKey) {
      const existing = (await ctx.db
        .query("runtimeRunEvents")
        .withIndex("by_owner_run_eventKey", (q: any) => q.eq("ownerId", ownerId).eq("runId", runId).eq("eventKey", eventKey))
        .first()) as RuntimeRunEventLike | null;
      if (existing) return existing;
    }
    const canAppendForStatus =
      run.status === "running" ||
      (options?.allowCancelledRun === true && run.status === "cancelled") ||
      (options?.allowWaitingApprovalRun === true && run.status === "waiting_approval");
    if (!canAppendForStatus) throw new Error("runtime_run_not_active");

    const seq = Math.max(0, Math.floor(run.lastEventSeq ?? 0)) + 1;
    const createdAt =
      typeof args.createdAt === "number" && Number.isFinite(args.createdAt) ? Math.floor(args.createdAt) : nowMs;
    const persistedPayload = projectRuntimeCommunityContextEventPayload({
      eventType,
      payload: args.payload,
      communityScopeId: run.communityId,
    });
    const id = await ctx.db.insert("runtimeRunEvents", {
      ownerId,
      threadId: thread._id,
      runId,
      seq,
      eventType,
      eventKey,
      payload: persistedPayload,
      createdAt,
    });
    await ctx.db.patch(run._id, {
      lastEventSeq: seq,
      updatedAt: nowMs,
    });
    const created = (await ctx.db.get(id)) as RuntimeRunEventLike | null;
    if (!created) throw new Error("runtime_event_create_failed");
    return created;
}

export const appendCloudRuntimeRunEvent = internalMutation({
  args: appendCloudRuntimeRunEventArgs,
  handler: async (ctx, args) =>
    await appendCloudRuntimeRunEventHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

export const recordRuntimeProviderContextAttestationInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    runId: v.string(),
    attestation: v.any(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const fail = (errorCode: string) => ({ ok: false as const, errorCode });
    const attestation = parseRuntimeProviderContextAttestation(args.attestation);
    if (!attestation) {
      return fail("runtime_provider_context_attestation_invalid");
    }
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId: args.ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (!run || run.threadId !== thread._id || run.status !== "running") {
      return fail("runtime_provider_context_attestation_run_invalid");
    }
    const ownerId = String(args.ownerId);
    const threadId = String(thread._id);
    const communityId = String(run.communityId ?? "").trim();
    const threadCommunityId = String(thread.communityId ?? "").trim();
    const modelId = String(run.modelId ?? "").trim();
    if (
      attestation.run_id !== runId ||
      attestation.scope.user_id !== ownerId ||
      attestation.scope.thread_id !== threadId ||
      !communityId ||
      threadCommunityId !== communityId ||
      attestation.scope.community_id !== communityId ||
      attestation.scope.community_context_version !==
        Math.max(0, Math.floor(Number(run.communityContextVersion ?? 0))) ||
      !modelId ||
      attestation.model.requested_model_id !== modelId
    ) {
      return fail("runtime_provider_context_attestation_scope_conflict");
    }

    const contextEventKey = `${runId}:runtime_context_resolved:1`;
    const contextEvent = (await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", contextEventKey),
      )
      .first()) as RuntimeRunEventLike | null;
    const contextPayload = asRecord(contextEvent?.payload);
    if (
      !contextPayload ||
      String(contextPayload.invocation_surface ?? "").trim() !==
        attestation.surface ||
      String(contextPayload.community_id ?? "").trim() !== communityId ||
      Math.max(
        0,
        Math.floor(Number(contextPayload.community_context_version ?? 0)),
      ) !== attestation.scope.community_context_version
    ) {
      return fail("runtime_provider_context_attestation_surface_conflict");
    }

    if (attestation.surface === "member_agent_dock") {
      if (!communityConversationScope(thread)) {
        return fail("runtime_provider_context_attestation_surface_conflict");
      }
    } else {
      return fail("runtime_provider_context_attestation_surface_conflict");
    }

    const eventKey = `${runId}:${RUNTIME_PROVIDER_CONTEXT_ATTESTATION_EVENT_TYPE}:initial:1`;
    const existing = (await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", eventKey),
      )
      .first()) as RuntimeRunEventLike | null;
    if (existing) {
      try {
        if (
          canonicalRuntimeProviderContextJson(existing.payload) ===
          canonicalRuntimeProviderContextJson(attestation)
        ) {
          return { ok: true as const, duplicate: true, eventId: existing._id };
        }
      } catch {
        // Existing malformed evidence is a conflict, never a dedupe match.
      }
      return fail("runtime_provider_context_attestation_conflict");
    }

    const nowMs = args.nowMs ?? Date.now();
    const seq = Math.max(0, Math.floor(run.lastEventSeq ?? 0)) + 1;
    const eventId = await ctx.db.insert("runtimeRunEvents", {
      ownerId: args.ownerId,
      threadId: thread._id,
      runId,
      seq,
      eventType: RUNTIME_PROVIDER_CONTEXT_ATTESTATION_EVENT_TYPE,
      eventKey,
      payload: attestation,
      createdAt: nowMs,
    });
    await ctx.db.patch(run._id, {
      lastEventSeq: seq,
      updatedAt: nowMs,
    });
    return { ok: true as const, duplicate: false, eventId };
  },
});

const finishCloudRuntimeRunArgs = {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadId: v.id("threads"),
    runId: v.string(),
    status: v.string(),
    reason: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    finishedAt: v.optional(v.number()),
    nowMs: v.optional(v.number()),
};

async function finishCloudRuntimeRunHandler(ctx: MutationCtx, args: ObjectType<typeof finishCloudRuntimeRunArgs>, ownerId: Id<"users">) {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const status = normalizeRunStatus(args.status);
    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId,
      runId,
    });
    if (!run) throw new Error("runtime_run_not_found");
    if (run.threadId !== thread._id) throw new Error("run_thread_conflict");
    if (run.status !== "running" && run.status !== "waiting_approval") return run;

    return await finalizeRuntimeRunRecord({
      ctx,
      ownerId,
      thread,
      run,
      status,
      reason: args.reason,
      errorCode: args.errorCode,
      errorMessage: args.errorMessage,
      nowMs,
      finishedAt: args.finishedAt,
    });
}

export const finishCloudRuntimeRun = internalMutation({
  args: finishCloudRuntimeRunArgs,
  handler: async (ctx, args) =>
    await finishCloudRuntimeRunHandler(ctx, args, await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    })),
});

export const setCloudRuntimeRunContextSnapshotInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    runId: v.string(),
    phase: v.union(v.literal("started"), v.literal("active"), v.literal("finished")),
    snapshot: v.any(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId: args.ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (!run) return null;
    if (run.threadId !== thread._id) throw new Error("run_thread_conflict");
    if (run.status !== "running") return run;
    const patch =
      args.phase === "started"
        ? {
            startedContextSnapshot: args.snapshot,
            activeContextSnapshot: args.snapshot,
            activeContextSnapshotUpdatedAt: nowMs,
            updatedAt: nowMs,
          }
        : args.phase === "finished"
          ? {
              finishedContextSnapshot: args.snapshot,
              activeContextSnapshot: args.snapshot,
              activeContextSnapshotUpdatedAt: nowMs,
              updatedAt: nowMs,
            }
          : {
              activeContextSnapshot: args.snapshot,
              activeContextSnapshotUpdatedAt: nowMs,
              updatedAt: nowMs,
            };
    await ctx.db.patch(run._id, patch);
    return (await ctx.db.get(run._id)) as RuntimeRunLike | null;
  },
});

export const touchCloudRuntimeRunHeartbeatInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    runId: v.string(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const thread = await requireOwnedCloudThread({
      ctx,
      ownerId: args.ownerId,
      threadId: args.threadId,
    });
    const runId = normalizeRunId(args.runId);
    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (!run) return null;
    if (run.threadId !== thread._id) throw new Error("run_thread_conflict");
    if (run.status !== "running") return run;
    await ctx.db.patch(run._id, {
      updatedAt: nowMs,
    });
    return await ctx.db.get(run._id);
  },
});

export const markCloudThreadAgentAttentionSeen = mutation({
  args: {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadKey: v.string(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    const threadKey = String(args.threadKey ?? "").trim();
    if (!threadKey) throw new Error("thread_key_required");
    const thread = await getCloudThreadByThreadKeyInternal({
      ctx,
      ownerId,
      threadKey,
    });
    if (!thread) return null;
    const latestRunId = String(thread.latestUserVisibleCompletedRunId ?? "").trim();
    if (!latestRunId) return thread;
    if (String(thread.lastSeenUserVisibleCompletedRunId ?? "").trim() === latestRunId) {
      return thread;
    }
    await ctx.db.patch(thread._id, {
      lastSeenUserVisibleCompletedRunId: latestRunId,
    });
    return (await ctx.db.get(thread._id)) as ThreadLike | null;
  },
});

async function cancelRuntimeRunByThreadKeyForOwner(args: {
  ctx: any;
  ownerId: any;
  threadKey: string;
  runId?: string;
  nowMs?: number;
}) {
  const { ctx, ownerId } = args;
  const nowMs = args.nowMs ?? Date.now();
  const threadKey = String(args.threadKey ?? "").trim();
  if (!threadKey) throw new Error("thread_key_required");
  const thread = await getCloudThreadByThreadKeyInternal({
    ctx,
    ownerId,
    threadKey,
  });
  if (!thread) return null;

  const explicitRunId = String(args.runId ?? "").trim();
  let run = explicitRunId
    ? await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId,
      runId: normalizeRunId(explicitRunId),
    })
    : await getRunningRuntimeRunByThread({
      ctx,
      threadId: thread._id,
    });
  if (!run && !explicitRunId) {
    run = (await ctx.db
      .query("runtimeRuns")
      .withIndex("by_thread_status_startedAt", (q: any) =>
        q.eq("threadId", thread._id).eq("status", "waiting_approval"),
      )
      .order("desc")
      .first()) as RuntimeRunLike | null;
  }
  if (!run) return null;
  if (run.threadId !== thread._id) throw new Error("run_thread_conflict");
  if (run.status !== "running" && run.status !== "waiting_approval") return run;

  const cancelledRun = await finalizeRuntimeRunRecord({
    ctx,
    ownerId,
    thread,
    run,
    status: "cancelled",
    reason: "user_cancelled",
    errorCode: "user_cancelled",
    errorMessage: "Run cancelled by user.",
    nowMs,
    finishedAt: nowMs,
  });
  if (run.parkedQuestionId !== undefined || run.parkedAt !== undefined) {
    await ctx.db.patch(run._id, {
      parkedQuestionId: undefined,
      parkedAt: undefined,
    });
  }
  return cancelledRun;
}

export const cancelCloudRuntimeRunByThreadKey = mutation({
  args: {
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    threadKey: v.string(),
    runId: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerIdForAuthenticatedRequest({
      ctx,
      ownerId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    return await cancelRuntimeRunByThreadKeyForOwner({
      ctx,
      ownerId,
      threadKey: args.threadKey,
      runId: args.runId,
      nowMs: args.nowMs,
    });
  },
});

export const cancelCloudRuntimeRunByThreadKeyInternal = internalMutation({
  args: {
    ownerId: v.id("users"),
    threadKey: v.string(),
    runId: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await cancelRuntimeRunByThreadKeyForOwner({
      ctx,
      ownerId: args.ownerId,
      threadKey: args.threadKey,
      runId: args.runId,
      nowMs: args.nowMs,
    });
  },
});

// Atomically reconcile funding settlement, assistant message persistence, and
// runtime run finalization for a Cloudflare Durable Object Pi harness turn
// (docs/specs/cloudflare-pi-harness-v1.md).
//
// Running all three in one Convex transaction guarantees:
// 1. Concurrent /runtime/runtime_cancel cannot interleave between checking
//    run.status and writing a non-partial assistant message.
// 2. If the funding receipt is already terminal (settled/indeterminate/failed,
//    e.g. from lease expiration or usage_complete=false), a verified claimToken
//    still reconciles and finishes the run cleanly instead of returning 403.
export const settleAgentDoTurnAtomicInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    threadKey: v.string(),
    communityId: v.id("communities"),
    runId: v.string(),
    outcome: v.union(v.literal("completed"), v.literal("failed"), v.literal("cancelled")),
    receiptKey: v.string(),
    claimToken: v.string(),
    promptTokens: v.number(),
    completionTokens: v.number(),
    providerRequests: v.optional(v.array(founderProviderRequestUsageValidator)),
    usageComplete: v.boolean(),
    providerStarted: v.boolean(),
    requestedModelId: v.string(),
    assistantText: v.string(),
    reason: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const runId = normalizeRunId(args.runId);
    const threadKey = String(args.threadKey ?? "").trim();

    const thread = (await ctx.db.get(args.threadId)) as ThreadLike | null;
    if (
      !thread ||
      thread.connectedAppId !== args.connectedAppId ||
      thread.ownerId !== args.ownerId ||
      thread.threadKey !== threadKey ||
      String(thread.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (
      !run ||
      run.connectedAppId !== args.connectedAppId ||
      run.threadId !== thread._id ||
      String(run.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    if (!isValidAgentDoReceiptKeyForRun(args.receiptKey, runId)) {
      return { ok: false as const, status: 403, code: "funding_receipt_mismatch" };
    }

    const receipt = await getUniqueFounderInferenceReceiptByKey(ctx, args.receiptKey);
    if (
      !receipt ||
      receipt.claimToken !== args.claimToken ||
      receipt.sourceRunId !== runId ||
      String(receipt.communityId) !== String(args.communityId) ||
      String(receipt.actorUserId) !== String(args.ownerId)
    ) {
      return { ok: false as const, status: 403, code: "founder_inference_receipt_claim_invalid" };
    }

    const settleEventKey = `${runId}:do_settle_completed:1`;
    const existingSettleEvent = await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", settleEventKey),
      )
      .first();

    if (run.status === "ok" || run.status === "error") {
      return {
        ok: true as const,
        alreadySettled: true,
        status: run.status,
        receiptStatus: receipt.status,
        assistantMessageId: null,
        assistantMessageKey: null,
        assistantMessageSeq: null,
      };
    }
    if (run.status === "cancelled" && receipt.status !== "authorized" && existingSettleEvent) {
      return {
        ok: true as const,
        alreadySettled: true,
        status: "cancelled" as const,
        receiptStatus: receipt.status,
        assistantMessageId: null,
        assistantMessageKey: null,
        assistantMessageSeq: null,
      };
    }
    if (run.status === "waiting_approval" && args.outcome === "completed") {
      return { ok: false as const, status: 409, code: "runtime_run_waiting_approval" };
    }
    if (
      run.status !== "running" &&
      run.status !== "cancelled" &&
      run.status !== "waiting_approval"
    ) {
      return {
        ok: true as const,
        alreadySettled: true,
        status: String(run.status),
        receiptStatus: receipt.status,
        assistantMessageId: null,
        assistantMessageKey: null,
        assistantMessageSeq: null,
      };
    }

    // Fence completion persistence against concurrent /runtime/runtime_cancel:
    // if the run is already cancelled inside this transaction, force cancelled.
    const effectiveOutcome: "completed" | "failed" | "cancelled" =
      run.status === "cancelled" ? "cancelled" : args.outcome;
    const finalStatus: "ok" | "cancelled" | "error" =
      effectiveOutcome === "completed"
        ? "ok"
        : effectiveOutcome === "cancelled"
          ? "cancelled"
          : "error";

    const errorCode =
      String(args.errorCode ?? "").trim() ||
      (effectiveOutcome === "cancelled" ? "user_cancelled" : "provider_error");
    const errorMessage =
      String(args.errorMessage ?? "").trim() ||
      (effectiveOutcome === "cancelled"
        ? "Run cancelled by user."
        : "The community agent could not complete this turn.");
    const reason =
      String(args.reason ?? "").trim() ||
      (effectiveOutcome === "completed" ? "completed" : errorCode);

    // 1. Finalize funding receipt if still authorized. Already-terminal receipts
    // with a verified claimToken are accepted as reconciled for crash recovery.
    let receiptStatus: string = receipt.status;
    if (receipt.status === "authorized") {
      if (effectiveOutcome === "completed") {
        const settled = await settleAuthorizedFounderInferenceReceipt({
          ctx,
          receiptKey: args.receiptKey,
          claimToken: args.claimToken,
          promptTokens: Math.max(0, Math.floor(args.promptTokens)),
          completionTokens: Math.max(0, Math.floor(args.completionTokens)),
          providerRequests: args.providerRequests,
          usageComplete: args.usageComplete,
          outcomeCode: "member_agent_dock_completed",
          nowMs,
        });
        receiptStatus = settled.status;
      } else {
        const providerExecutionStarted =
          receipt.providerStartedAt !== undefined || args.providerStarted;
        const failed = await finalizeFounderInferenceFailureInTransaction({
          ctx,
          receipt,
          claimToken: args.claimToken,
          promptTokens: Math.max(0, Math.floor(args.promptTokens)),
          completionTokens: Math.max(0, Math.floor(args.completionTokens)),
          providerRequests: args.providerRequests,
          usageComplete: providerExecutionStarted ? args.usageComplete : true,
          failureCode: errorCode,
          disposition: providerExecutionStarted ? "indeterminate" : "failed",
          nowMs,
        });
        receiptStatus = failed.status;
      }
    }

    // 2. Persist assistant message atomically (server-derived messageKey).
    const assistantMessageKey = `assistant:${threadKey}:${runId}`;
    const shouldPersistMessage =
      effectiveOutcome === "completed" || args.assistantText.trim().length > 0;
    let persistedMessage: { _id?: unknown; messageKey?: unknown; seq?: unknown } | null = null;
    if (shouldPersistMessage) {
      persistedMessage = (await upsertCloudThreadMessageByMessageKeyHandler(
        ctx,
        {
          ownerId: args.ownerId,
          threadId: args.threadId,
          messageKey: assistantMessageKey,
          role: "assistant",
          contentJson: {
            text: args.assistantText,
            meta: {
              model_id: args.requestedModelId,
              runtime_engine_id: "cloudflare_pi_do",
              inference_source: "platform",
              lane: "platform",
              ...(effectiveOutcome !== "completed"
                ? {
                    partial_run: {
                      incomplete: true,
                      status: finalStatus === "cancelled" ? "cancelled" : "error",
                      reason,
                      error_code: errorCode,
                      error_message: errorMessage,
                    },
                  }
                : null),
            },
          },
          engineId: "cloudflare_pi_do",
          modelId: args.requestedModelId,
          runId,
          nowMs,
        },
        args.ownerId,
        args.connectedAppId,
      )) as { _id?: unknown; messageKey?: unknown; seq?: unknown } | null;
    }

    // 3. Record settle completion receipt event for idempotency even when run was pre-cancelled.
    const settleEvent = await appendCloudRuntimeRunEventHandler(
      ctx,
      {
        ownerId: args.ownerId,
        threadId: thread._id,
        runId,
        eventType: "do_settle_completed",
        eventKey: settleEventKey,
        payload: { run_id: runId, status: finalStatus, receipt_status: receiptStatus },
        nowMs,
      },
      args.ownerId,
      { connectedAppId: args.connectedAppId, allowCancelledRun: true, allowWaitingApprovalRun: true },
    );
    const updatedLastEventSeq = Math.max(
      Math.max(0, Math.floor(run.lastEventSeq ?? 0)),
      Math.max(0, Math.floor(settleEvent.seq ?? 0)),
    );

    // 4. Finalize the run record if still running or parked (preserve cancelled if already cancelled).
    if (run.status === "running" || run.status === "waiting_approval") {
      await finalizeRuntimeRunRecord({
        ctx,
        ownerId: args.ownerId,
        thread,
        run: { ...run, lastEventSeq: updatedLastEventSeq },
        status: finalStatus,
        reason,
        errorCode: effectiveOutcome === "completed" ? undefined : errorCode,
        errorMessage: effectiveOutcome === "completed" ? undefined : errorMessage,
        nowMs,
        finishedAt: nowMs,
      });
      if (run.parkedQuestionId !== undefined || run.parkedAt !== undefined) {
        await ctx.db.patch(run._id, {
          parkedQuestionId: undefined,
          parkedAt: undefined,
        });
      }
    }

    return {
      ok: true as const,
      alreadySettled: false,
      status: finalStatus,
      receiptStatus,
      assistantMessageId: String(persistedMessage?._id ?? "").trim() || null,
      assistantMessageKey: String(persistedMessage?.messageKey ?? "").trim() || null,
      assistantMessageSeq: Number.isFinite(Number(persistedMessage?.seq))
        ? Math.max(0, Math.floor(Number(persistedMessage?.seq)))
        : null,
    };
  },
});

// Atomically settles the pre-park founder funding slice and transitions a running
// Cloudflare DO turn to "waiting_approval" so the 10-minute funding lease is
// released before the Durable Object hibernates for an approval card.
export const parkAgentDoTurnAtomicInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    threadKey: v.string(),
    communityId: v.id("communities"),
    runId: v.string(),
    questionId: v.id("communityGuideQuestions"),
    receiptKey: v.string(),
    claimToken: v.string(),
    promptTokens: v.number(),
    completionTokens: v.number(),
    providerRequests: v.optional(v.array(founderProviderRequestUsageValidator)),
    usageComplete: v.boolean(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const runId = normalizeRunId(args.runId);
    const threadKey = String(args.threadKey ?? "").trim();

    const thread = (await ctx.db.get(args.threadId)) as ThreadLike | null;
    if (
      !thread ||
      thread.connectedAppId !== args.connectedAppId ||
      thread.ownerId !== args.ownerId ||
      thread.threadKey !== threadKey ||
      String(thread.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (
      !run ||
      run.connectedAppId !== args.connectedAppId ||
      run.threadId !== thread._id ||
      String(run.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const question = (await ctx.db.get(args.questionId)) as {
      connectedAppId?: string;
      _id: Id<"communityGuideQuestions">;
      communityId: Id<"communities">;
      userId: Id<"users">;
      runId?: string;
      status: string;
      question: string;
    } | null;
    if (
      !question ||
      question.connectedAppId !== args.connectedAppId ||
      String(question.userId) !== String(args.ownerId) ||
      String(question.communityId) !== String(args.communityId) ||
      question.runId !== runId
    ) {
      return { ok: false as const, status: 404, code: "guide_question_not_found" };
    }

    if (!isValidAgentDoReceiptKeyForRun(args.receiptKey, runId)) {
      return { ok: false as const, status: 403, code: "funding_receipt_mismatch" };
    }

    const receipt = await getUniqueFounderInferenceReceiptByKey(ctx, args.receiptKey);
    if (
      !receipt ||
      receipt.claimToken !== args.claimToken ||
      receipt.sourceRunId !== runId ||
      String(receipt.communityId) !== String(args.communityId) ||
      String(receipt.actorUserId) !== String(args.ownerId)
    ) {
      return { ok: false as const, status: 403, code: "founder_inference_receipt_claim_invalid" };
    }

    // Idempotent retry when this exact (runId, questionId) park was already recorded,
    // including delayed duplicate /park deliveries arriving after /resume or /settle.
    const parkEventKey = `${runId}:do_turn_parked:${String(args.questionId)}`;
    const existingParkEvent = await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", parkEventKey),
      )
      .first();
    if (
      existingParkEvent ||
      (run.status === "waiting_approval" &&
        String(run.parkedQuestionId ?? "") === String(args.questionId))
    ) {
      return {
        ok: true as const,
        alreadyParked: true,
        status:
          run.status === "waiting_approval"
            ? ("waiting_approval" as const)
            : run.status === "cancelled"
              ? ("cancelled" as const)
              : ("already_resumed" as const),
        receiptStatus: receipt.status,
        questionStatus: question.status,
      };
    }

    // Respect concurrent /runtime/runtime_cancel inside the same serializable transaction.
    if (run.status === "cancelled") {
      let receiptStatus: string = receipt.status;
      if (receipt.status === "authorized") {
        const failed = await finalizeFounderInferenceFailureInTransaction({
          ctx,
          receipt,
          claimToken: args.claimToken,
          promptTokens: Math.max(0, Math.floor(args.promptTokens)),
          completionTokens: Math.max(0, Math.floor(args.completionTokens)),
          providerRequests: args.providerRequests,
          usageComplete: args.usageComplete,
          failureCode: "user_cancelled",
          disposition: "indeterminate",
          nowMs,
        });
        receiptStatus = failed.status;
      }
      return {
        ok: true as const,
        alreadyParked: false,
        status: "cancelled" as const,
        receiptStatus,
        questionStatus: question.status,
      };
    }

    if (run.status !== "running") {
      return { ok: false as const, status: 409, code: "runtime_run_not_active" };
    }

    if (
      question.status !== "waiting" &&
      question.status !== "running" &&
      question.status !== "done" &&
      question.status !== "declined" &&
      question.status !== "failed"
    ) {
      return { ok: false as const, status: 409, code: "guide_question_not_waiting" };
    }

    // A brand-new park must settle the currently authorized funding slice; an already-settled
    // older receipt cannot park a subsequent resumed continuation.
    if (receipt.status !== "authorized") {
      return { ok: false as const, status: 409, code: "funding_receipt_not_authorized" };
    }

    const settled = await settleAuthorizedFounderInferenceReceipt({
      ctx,
      receiptKey: args.receiptKey,
      claimToken: args.claimToken,
      promptTokens: Math.max(0, Math.floor(args.promptTokens)),
      completionTokens: Math.max(0, Math.floor(args.completionTokens)),
      providerRequests: args.providerRequests,
      usageComplete: args.usageComplete,
      outcomeCode: "member_agent_dock_parked_approval",
      nowMs,
    });
    const receiptStatus: string = settled.status;

    const parkEvent = await appendCloudRuntimeRunEventHandler(
      ctx,
      {
        ownerId: args.ownerId,
        threadId: thread._id,
        runId,
        eventType: "do_turn_parked",
        eventKey: parkEventKey,
        payload: {
          run_id: runId,
          question_id: String(args.questionId),
          question: question.question,
          question_status: question.status,
          receipt_status: receiptStatus,
        },
        nowMs,
      },
      args.ownerId,
      { connectedAppId: args.connectedAppId },
    );
    const updatedLastEventSeq = Math.max(
      Math.max(0, Math.floor(run.lastEventSeq ?? 0)),
      Math.max(0, Math.floor(parkEvent.seq ?? 0)),
    );

    await ctx.db.patch(run._id, {
      status: "waiting_approval",
      parkedQuestionId: args.questionId,
      parkedAt: nowMs,
      lastEventSeq: updatedLastEventSeq,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      alreadyParked: false,
      status: "waiting_approval" as const,
      receiptStatus,
      questionStatus: question.status,
    };
  },
});

export const readAgentDoResumeStateInternal = internalQuery({
  args: {
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    threadKey: v.string(),
    communityId: v.id("communities"),
    runId: v.string(),
    questionId: v.id("communityGuideQuestions"),
  },
  handler: async (ctx, args) => {
    const runId = normalizeRunId(args.runId);
    const threadKey = String(args.threadKey ?? "").trim();

    const thread = (await ctx.db.get(args.threadId)) as ThreadLike | null;
    if (
      !thread ||
      thread.connectedAppId !== args.connectedAppId ||
      thread.ownerId !== args.ownerId ||
      thread.threadKey !== threadKey ||
      String(thread.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (
      !run ||
      run.connectedAppId !== args.connectedAppId ||
      run.threadId !== thread._id ||
      String(run.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const question = (await ctx.db.get(args.questionId)) as {
      connectedAppId?: string;
      _id: Id<"communityGuideQuestions">;
      communityId: Id<"communities">;
      userId: Id<"users">;
      runId?: string;
      status: string;
      question: string;
      resultLine?: string;
      resultPath?: string;
    } | null;
    if (
      !question ||
      question.connectedAppId !== args.connectedAppId ||
      String(question.userId) !== String(args.ownerId) ||
      String(question.communityId) !== String(args.communityId) ||
      question.runId !== runId
    ) {
      return { ok: false as const, status: 404, code: "guide_question_not_found" };
    }

    if (
      run.status !== "waiting_approval" ||
      String(run.parkedQuestionId ?? "") !== String(args.questionId)
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "runtime_run_not_parked",
        runStatus: run.status,
      };
    }

    if (question.status === "waiting" || question.status === "running") {
      return {
        ok: false as const,
        status: 409,
        code: "guide_question_still_waiting",
        questionStatus: question.status,
      };
    }

    const competingRun = await getRunningRuntimeRunByThread({
      ctx,
      threadId: thread._id,
    });
    if (competingRun && competingRun.runId !== runId) {
      return { ok: false as const, status: 409, code: "thread_run_in_progress" };
    }

    return {
      ok: true as const,
      runId,
      threadId: String(thread._id),
      threadKey,
      communityId: String(args.communityId),
      modelId: run.modelId ?? null,
      question: {
        id: String(question._id),
        question: question.question,
        status:
          question.status === "done" || question.status === "failed"
            ? (question.status as "done" | "failed")
            : ("declined" as const),
        resultLine: question.resultLine ?? null,
        resultPath: question.resultPath ?? null,
      },
    };
  },
});

export const resumeAgentDoTurnAtomicInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    threadKey: v.string(),
    communityId: v.id("communities"),
    runId: v.string(),
    questionId: v.id("communityGuideQuestions"),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const runId = normalizeRunId(args.runId);
    const threadKey = String(args.threadKey ?? "").trim();

    const thread = (await ctx.db.get(args.threadId)) as ThreadLike | null;
    if (
      !thread ||
      thread.connectedAppId !== args.connectedAppId ||
      thread.ownerId !== args.ownerId ||
      thread.threadKey !== threadKey ||
      String(thread.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    const run = await getRuntimeRunByOwnerRunId({
      ctx,
      ownerId: args.ownerId,
      runId,
    });
    if (
      !run ||
      run.connectedAppId !== args.connectedAppId ||
      run.threadId !== thread._id ||
      String(run.communityId ?? "") !== String(args.communityId)
    ) {
      return { ok: false as const, status: 404, code: "runtime_run_not_found" };
    }

    if (
      run.status !== "waiting_approval" ||
      String(run.parkedQuestionId ?? "") !== String(args.questionId)
    ) {
      return { ok: false as const, status: 409, code: "runtime_run_not_parked" };
    }

    const resumeEventKey = `${runId}:do_turn_resumed:${String(args.questionId)}`;
    const existingResumeEvent = await ctx.db
      .query("runtimeRunEvents")
      .withIndex("by_owner_run_eventKey", (q: any) =>
        q.eq("ownerId", args.ownerId).eq("runId", runId).eq("eventKey", resumeEventKey),
      )
      .first();
    if (existingResumeEvent) {
      return { ok: false as const, status: 409, code: "runtime_run_already_resumed" };
    }

    const question = (await ctx.db.get(args.questionId)) as {
      connectedAppId?: string;
      _id: Id<"communityGuideQuestions">;
      communityId: Id<"communities">;
      userId: Id<"users">;
      runId?: string;
      status: string;
      question: string;
      resultLine?: string;
      resultPath?: string;
    } | null;
    if (
      !question ||
      question.connectedAppId !== args.connectedAppId ||
      String(question.userId) !== String(args.ownerId) ||
      String(question.communityId) !== String(args.communityId) ||
      question.runId !== runId
    ) {
      return { ok: false as const, status: 404, code: "guide_question_not_found" };
    }
    if (question.status === "waiting" || question.status === "running") {
      return { ok: false as const, status: 409, code: "guide_question_still_waiting" };
    }

    const competingRun = await getRunningRuntimeRunByThread({
      ctx,
      threadId: thread._id,
    });
    if (competingRun && competingRun.runId !== runId) {
      return { ok: false as const, status: 409, code: "thread_run_in_progress" };
    }

    const expectedReceiptKey = `member_agent_dock:${runId}:resume:${String(args.questionId)}`;
    const resumeEvent = await appendCloudRuntimeRunEventHandler(
      ctx,
      {
        ownerId: args.ownerId,
        threadId: thread._id,
        runId,
        eventType: "do_turn_resumed",
        eventKey: resumeEventKey,
        payload: {
          run_id: runId,
          question_id: String(args.questionId),
          question_status: question.status,
          receipt_key: expectedReceiptKey,
        },
        nowMs,
      },
      args.ownerId,
      { connectedAppId: args.connectedAppId, allowWaitingApprovalRun: true },
    );
    const updatedLastEventSeq = Math.max(
      Math.max(0, Math.floor(run.lastEventSeq ?? 0)),
      Math.max(0, Math.floor(resumeEvent.seq ?? 0)),
    );

    await ctx.db.patch(run._id, {
      status: "running",
      parkedQuestionId: undefined,
      parkedAt: undefined,
      lastEventSeq: updatedLastEventSeq,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      runId,
      status: "running" as const,
      question: {
        id: String(question._id),
        question: question.question,
        status:
          question.status === "done" || question.status === "failed"
            ? (question.status as "done" | "failed")
            : ("declined" as const),
        resultLine: question.resultLine ?? null,
        resultPath: question.resultPath ?? null,
      },
    };
  },
});

