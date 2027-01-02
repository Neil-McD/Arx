// Only a fresh, dedicated Mac approval can address the active web episode.
// Keep the narrower app tool ceiling, even on a shared thread.
import { activeCommunityConversation, ensureCommunityAgentConversationHandler } from "./threads";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { CommunityAgentSurfaceContextV1 } from "../shared/communityAgentSurfaceContext";
import { GUIDE_QUESTION_WAIT_MS, WAITING_FOR_PERSON, answerLineForGuide, postResultLine } from "../shared/guideQuestions";
import { DEFAULT_RUNTIME_KERNEL_BUDGET } from "../shared/runtimeKernelTypes";
import { takeAccessBudgets } from "./accessBudgets";
import { sha256Hex } from "./communityCheckoutBuyer";
import { readCanonicalCommunityAgentContext } from "./communityAgentContext";
import { resolveActiveCharacterForMember } from "./communityCharacters";
import { resolveCommunityChannelActor } from "./communityChannelAccess";
import { resolveAuthorizedCommunityChannel } from "./communityChannelCore";
import { buildCommunityTurnContract, summarizeCommunityTurnContract } from "../shared/communityTurnContract";
import { createCommunityInteractionComposerMessageCore } from "./communityInteractions";
import { eventViewer } from "./communityEventAudience";
import { memberCredentialArgs, resolveConnectedMemberActor, resolveConnectedMemberSession, type ConnectedMemberActor } from "./connectedAppMemberAccess";
import { memberLearning } from "./connectedAppMemberLearning";
import { memberPods } from "./connectedAppMemberCommunity";
import { memberPage } from "./connectedAppMemberPages";
import { parseGuideRequest, parseMemberRequest, type GuideRequest } from "./connectedAppMemberRequest";
import { executeMemberContent, readMemberThread } from "./connectedAppMemberContent";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { claimCommunityInferenceFundingSession, markCommunityInferenceFundingSessionProviderStarted } from "./founderInferenceRuntime";
import { findReceipt, receiptScope } from "./polynetCanonicalReceipts";

type Turn = Doc<"connectedAppGuideTurns">;
type Card = Doc<"communityGuideQuestions">;
type Auth = Extract<Awaited<ReturnType<typeof resolveConnectedMemberActor>>, { actor: unknown }>;
type Surface = Extract<CommunityAgentSurfaceContextV1, { kind: "community" }>;
const required = ["member:read", "guide:chat"] as const;
const ticketLifetime = 60_000;
const executionLifetime = 10 * 60_000;
const cleared = { ticketHash: undefined, ticketExpiresAt: undefined, executionHash: undefined, executionExpiresAt: undefined, executionReceiptKey: undefined };
const active = (t: Turn) => ["queued", "running", "waiting_for_approval"].includes(t.status);
const byRun = (ctx: MutationCtx, runId: string) => ctx.db.query("connectedAppGuideTurns")
  .withIndex("by_run", q => q.eq("runId", runId)).unique();
const owns = (actor: ConnectedMemberActor, row: Card | null): row is Card =>
  !!row && row.connectedAppId === actor.appId && row.communityId === actor.communityId &&
  row.userId === actor.userId && row.kind === "post" && !row.ownAiApp && row.toolName === "polynet_post";
const memberChannelActor = (ctx: MutationCtx, { communityId, userId }: ConnectedMemberActor) =>
  resolveCommunityChannelActor({ ctx, communityId, userId, kind: "community_app" });

async function validateSurface(ctx: MutationCtx, auth: Auth, raw: unknown): Promise<Surface | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { location, ...rest } = raw as Record<string, unknown>;
  if (typeof location !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(location)) return null;
  const fields = Object.entries(rest);
  const { actor, community } = auth;
  const surface: Surface = { version: 1, kind: "community", community_slug: community.slug,
    section: "agent", app_location: location };
  if (!fields.length) return surface;
  const [[kind, value]] = fields;
  if (fields.length !== 1 || typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) return null;
  const { communityId, userId } = actor;
  try {
    switch (kind) {
      case "channel":
        await resolveAuthorizedCommunityChannel({ ctx, communityId, capability: "canRead",
          actor: await memberChannelActor(ctx, actor), channelSlug: value });
        surface.section = "chat";
        break;
      case "thread_id":
        await readMemberThread(ctx, communityId, await memberChannelActor(ctx, actor), value);
        surface.section = "chat";
        break;
      case "course_id":
      case "lesson_id": {
        const learning = await memberLearning(ctx, actor);
        if (kind === "course_id") await learning.courseById(value);
        else await learning.visibleLesson(value);
        surface.section = "resources";
        break;
      }
      case "pod_slug":
        await memberPods(ctx, actor, await memberChannelActor(ctx, actor)).bySlug(value);
        surface.section = "chat";
        break;
      case "event_id": {
        const id = ctx.db.normalizeId("communityEvents", value);
        const row = id && await ctx.db.get(id);
        if (!row || row.communityId !== communityId || row.status !== "live" ||
            !await eventViewer(ctx, communityId, userId, undefined, actor.principalKind)(row)) return null;
        surface.section = "events";
        break;
      }
      default: return null;
    }
    return { ...surface, app_object: { kind, value } };
  } catch { return null; }
}

// Transport credentials and receipts always belong to the app. Only the
// canonical thread, messages and runtime run use the web storage namespace.
const storageApp = (source: Turn | ConnectedMemberActor) => source.desktopGuide ? undefined : source.appId;

async function webTurnStatus(ctx: QueryCtx, threadId: Id<"threads">) {
  for (const status of ["running", "waiting_approval"] as const) {
    if (await ctx.db.query("runtimeRuns").withIndex("by_thread_status_startedAt",
      q => q.eq("threadId", threadId).eq("status", status)).first()) return status;
  }
  return null;
}

function history(ctx: QueryCtx, actor: ConnectedMemberActor, threadId: Id<"threads">, before = Number.MAX_SAFE_INTEGER) {
  return ctx.db.query("cloudMessages").withIndex("by_app_thread_seq", q => q.eq("connectedAppId", storageApp(actor))
    .eq("threadId", threadId).eq("ownerId", actor.userId).lt("seq", before))
    .filter(q => q.or(q.eq(q.field("role"), "assistant"), q.eq(q.field("role"), "user"))).order("desc");
}
function message(row: Doc<"cloudMessages">) {
  return { id: row._id, role: row.role, text: String(row.contentJson?.text ?? ""), created_at: new Date(row.createdAt).toISOString() };
}
async function turnDto(ctx: QueryCtx, turn: Turn, expiredApproval = false) {
  if (expiredApproval) {
    return { id: turn.turnId, status: "failed" as const, character: turn.characterSlug ?? null, message: null, approval_id: null,
      error: { code: "approval_expired", message: "The Guide could not finish this turn." }, poll_after_ms: null };
  }
  const row = turn.assistantId && await ctx.db.get(turn.assistantId);
  return { id: turn.turnId, status: turn.status, character: turn.characterSlug ?? null,
    message: row && row.connectedAppId === storageApp(turn) && row.threadId === turn.threadId && row.runId === turn.runId &&
      row.ownerId === turn.userId && row.role === "assistant" ? message(row) : null,
    approval_id: turn.status === "waiting_for_approval" ? turn.questionId ?? null : null,
    error: turn.errorCode ? { code: turn.errorCode, message: "The Guide could not finish this turn." } : null,
    poll_after_ms: turn.status === "queued" || turn.status === "running" ? 3000 : null };
}

type GuideRead = Extract<GuideRequest, { route: "guide/turn" | "guide/thread" | "guide/approvals" }>;
type OnExpired = (turn: Turn) => Promise<void>;

function ownsTurn(actor: ConnectedMemberActor, turn: Turn | null): turn is Turn {
  return !!turn && actor.desktopGuide === turn.desktopGuide && turn.appId === actor.appId && turn.userId === actor.userId && turn.communityId === actor.communityId;
}

async function ownsTurnThread(ctx: QueryCtx, actor: ConnectedMemberActor, turn: Turn) {
  if (actor.desktopGuide) {
    const active = await activeCommunityConversation(ctx, actor.communityId, actor.userId);
    return active?.thread._id === turn.threadId;
  }
  const thread = await ctx.db.get(turn.threadId);
  return thread?.connectedAppId === actor.appId && thread.ownerId === actor.userId && thread.communityId === actor.communityId &&
    (turn.characterId ? thread.characterId === turn.characterId : thread.characterSlug === turn.characterSlug);
}

async function findGuideThread(ctx: QueryCtx, actor: ConnectedMemberActor, character: Doc<"communityCharacters"> | null) {
  const { appId, userId, communityId } = actor;
  if (actor.desktopGuide) return (await activeCommunityConversation(ctx, communityId, userId))?.thread ?? null;
  if (character) {
    const thread = await ctx.db.query("threads").withIndex("by_app_member_character_id",
      q => q.eq("connectedAppId", appId).eq("ownerId", userId).eq("communityId", communityId)
        .eq("characterId", character._id)).unique();
    if (thread) return thread;
  }
  // Default Guide and pre-ID character threads. A reused slug must never open
  // the history of a thread already bound to another character.
  return ctx.db.query("threads").withIndex("by_app_member_character",
    q => q.eq("connectedAppId", appId).eq("ownerId", userId).eq("communityId", communityId)
      .eq("characterSlug", character?.slug)).filter(q => q.eq(q.field("characterId"), undefined)).unique();
}

async function approvalView(ctx: QueryCtx, actor: ConnectedMemberActor, turn: Turn, onExpired?: OnExpired) {
  if (turn.status !== "waiting_for_approval") return { expired: false, card: null };
  const card = turn.questionId ? await ctx.db.get(turn.questionId) : null;
  if (owns(actor, card) && card.runId === turn.runId && card.status === "waiting" &&
      card.createdAt + GUIDE_QUESTION_WAIT_MS > Date.now()) return { expired: false, card };
  await onExpired?.(turn);
  return { expired: true, card: null };
}

async function guideThreadState(ctx: QueryCtx, actor: ConnectedMemberActor, slug?: string, onExpired?: OnExpired) {
  if (actor.desktopGuide && slug) return null;
  const character = slug ? await resolveActiveCharacterForMember(ctx, actor.communityId, slug) : null;
  if (slug && !character) return null;
  const thread = await findGuideThread(ctx, actor, character);
  const latest = thread && await ctx.db.query("connectedAppGuideTurns").withIndex("by_thread_createdAt",
    q => q.eq("threadId", thread._id)).order("desc").first();
  const current = ownsTurn(actor, latest) && active(latest) ? latest : null;
  const view = current && await approvalView(ctx, actor, current, onExpired);
  return { thread, character, current: view?.expired ? null : current, card: view?.card };
}

// Both starts and approval continuations acquire the same slot in this mutation.
// An approval at rest only blocks its own thread.
async function hasInFlightTurn(ctx: QueryCtx, { appId, userId, communityId }: ConnectedMemberActor) {
  for (const status of ["queued", "running"] as const) {
    const row = await ctx.db.query("connectedAppGuideTurns").withIndex("by_app_user_community_status",
      q => q.eq("appId", appId).eq("userId", userId).eq("communityId", communityId).eq("status", status)).first();
    if (row) return true;
  }
  return false;
}

async function postDestination(ctx: MutationCtx, actor: ConnectedMemberActor, slug: string) {
  const channelActor = await memberChannelActor(ctx, actor);
  const access = { ctx, actor: channelActor, communityId: actor.communityId, channelSlug: slug };
  await resolveAuthorizedCommunityChannel({ ...access, capability: "canRead" });
  const channel = await resolveAuthorizedCommunityChannel({ ...access, capability: "canPost" });
  return { channelActor, channel };
}

async function expire(ctx: MutationCtx, turn: Turn, code: string) {
  const now = Date.now();
  await ctx.db.patch(turn._id, { ...cleared, status: "failed", errorCode: code, updatedAt: now });
  const card = turn.questionId && await ctx.db.get(turn.questionId);
  if (card && card.runId === turn.runId && card.connectedAppId === turn.appId && card.status === "waiting") {
    await ctx.db.patch(card._id, { status: "declined", answeredAt: now, dropped: true });
  }
  const run = await ctx.db.query("runtimeRuns").withIndex("by_app_owner_run", q => q.eq("connectedAppId", storageApp(turn))
    .eq("ownerId", turn.userId).eq("runId", turn.runId)).unique();
  if (run && (run.status === "waiting_approval" || run.status === "running")) {
    await ctx.db.patch(run._id, { status: "cancelled", updatedAt: now, finishedAt: now, reason: code });
  }
}

// Both HTTP paths project the same state. Only the budgeted mutation can
// persist expiry. An edge-attested query never writes, even on a stale card.
async function readGuide(ctx: QueryCtx, auth: Auth, req: GuideRead, options: {
  includeStreamScope?: boolean; cursorKey?: string; onExpired?: OnExpired;
}) {
  const { actor, app } = auth;
  const { appId, userId, communityId } = actor;
  if (req.route === "guide/turn") {
    const turn = await ctx.db.query("connectedAppGuideTurns").withIndex("by_app_user_turn",
      q => q.eq("appId", appId).eq("userId", userId).eq("turnId", req.target)).unique();
    if (!ownsTurn(actor, turn) || !await ownsTurnThread(ctx, actor, turn)) return { error: "guide_turn_not_found" };
    const view = await approvalView(ctx, actor, turn, options.onExpired);
    return {
      data: await turnDto(ctx, turn, view.expired), appId,
      ...(options.includeStreamScope ? { streamScope: {
        appId, userId, communityId, threadId: turn.threadId, runId: turn.runId, turnId: turn.turnId,
      } } : {}),
    };
  }
  const state = await guideThreadState(ctx, actor, req.character, options.onExpired);
  if (!state) return { error: "resource_not_found" };
  const { thread, current, card } = state;
  const secret = options.cursorKey ?? app.memberCursorKey;
  if (!secret) return { needsCursorKey: true as const, appDocId: app._id };
  const page = await memberPage(actor, actor.desktopGuide ? { ...req, target: thread?._id ?? "new" } : req, secret);
  if (req.route === "guide/thread") {
    const rows = thread ? await history(ctx, actor, thread._id, page.position ? Number(page.position) : undefined).take(req.limit + 1) : [];
    const next = rows.length > req.limit ? String(rows[req.limit - 1].seq) : null;
    return { data: { ...await page.page(rows.slice(0, req.limit).reverse().map(message), next),
      ...(actor.desktopGuide ? { thread_id: thread?._id ?? "new", web_turn: thread && !current ? await webTurnStatus(ctx, thread._id) : null } : {}),
      active_turn_id: current?.turnId ?? null, character: req.character ?? null }, appId };
  }
  const items = current && card ? [{
    id: card._id, turn_id: current.turnId, kind: "post", question: card.question, text: card.text ?? "",
    destination: card.place ?? "", expires_at: new Date(card.createdAt + GUIDE_QUESTION_WAIT_MS).toISOString(),
  }] : [];
  return { data: await page.page(items, null), appId };
}

export const memberGuideReadInternal = internalQuery({
  args: { ...memberCredentialArgs, path: v.string(), search: v.string(), includeStreamScope: v.optional(v.boolean()) },
  handler: async (ctx, input) => {
    const auth = await resolveConnectedMemberActor(ctx, input, required);
    if (auth.error) return auth;
    const req = parseGuideRequest({ method: "GET", path: input.path, search: input.search, body: "", key: "" });
    if (!req || (req.route !== "guide/turn" && !("cursor" in req))) return { error: "invalid_request" };
    return readGuide(ctx, auth, req, { includeStreamScope: input.includeStreamScope });
  },
});

export const memberGuideInternal = internalMutation({
  args: { ...memberCredentialArgs, method: v.union(v.literal("GET"), v.literal("POST")),
    path: v.string(), search: v.string(), body: v.string(), key: v.string(), ticketHash: v.optional(v.string()) },
  handler: async (ctx, input) => {
    const auth = await resolveConnectedMemberActor(ctx, input, required);
    if (auth.error) return auth;
    const req = parseGuideRequest(input);
    if (!req) return { error: "invalid_request" };
    const { actor, app } = auth;
    const { appId, userId, communityId, sessionId } = actor;
    const now = Date.now();
    const onExpired = (turn: Turn) => expire(ctx, turn, "approval_expired");
    if (req.route === "guide/turn" || "cursor" in req) {
      const budget = await takeAccessBudgets(ctx, { userId, connectedAppId: appId, takes: [{ budget: "read", scope: "" }] });
      if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs };
      let cursorKey = app.memberCursorKey;
      if ("cursor" in req && !cursorKey) {
        cursorKey = crypto.randomUUID();
        await ctx.db.patch(app._id, { memberCursorKey: cursorKey });
      }
      return readGuide(ctx, auth, req, { cursorKey, onExpired });
    }
    if (actor.desktopGuide
      ? req.route !== "guide/start" || !req.expectedThread || !!req.character || req.surface !== undefined
      : req.route === "guide/start" && req.expectedThread !== undefined) return { error: "invalid_request" };
    const yes = req.route === "guide/answer" && req.answer === "yes";
    if (yes && !actor.scopes.includes("member:write")) return { error: "insufficient_scope" };
    const surface = req.route === "guide/start" && req.surface !== undefined ? await validateSurface(ctx, auth, req.surface) : undefined;
    if (surface === null) return { error: "invalid_surface_context" };
    const scope = await receiptScope({ connectedAppId: appId, communityId, userId, principalKind: actor.principalKind,
      toolName: "polynet_write" as const, idempotencyKey: input.key, requestFingerprint: await sha256Hex(JSON.stringify(
        req.route === "guide/start" ? { ...req, surface } : req)) });
    const previous = await findReceipt(ctx, scope);
    if (previous) {
      if (previous.requestFingerprint !== scope.requestFingerprint) return { error: "idempotency_key_conflict" };
      if (req.route === "guide/start") {
        const turn = await byRun(ctx, previous.result.runId);
        // A replay authenticates the original turn without re-admitting its character.
        if (!ownsTurn(actor, turn) || turn.characterSlug !== req.character || !await ownsTurnThread(ctx, actor, turn))
          return { error: "guide_turn_not_found" };
        if (turn.status === "failed" && turn.errorCode) {
          const admitted = await ctx.db.query("runtimeRuns").withIndex("by_app_owner_run", q =>
            q.eq("connectedAppId", storageApp(turn)).eq("ownerId", userId).eq("runId", turn.runId)).unique();
          if (!admitted) return { error: turn.errorCode };
        }
        return { status: 202, data: await turnDto(ctx, turn) };
      }
      return { status: 202, data: previous.result.data };
    }
    const budget = await takeAccessBudgets(ctx, { userId, connectedAppId: appId, takes: [{ budget: "light", scope: "" }] });
    if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs };
    const save = async (runId: string, data: unknown) => {
      await ctx.db.insert("polynetCanonicalOperationReceipts", { ...scope, status: "completed",
        attemptCount: 1, createdAt: now, updatedAt: now, result: { data, runId } });
    };
    const ticket = { ticketHash: input.ticketHash, ticketExpiresAt: now + ticketLifetime };
    if (req.route === "guide/start") {
      const state = await guideThreadState(ctx, actor, req.character, onExpired);
      if (!state) return { error: "resource_not_found" };
      const { thread, character, current } = state;
      if (actor.desktopGuide && req.expectedThread !== (thread?._id ?? "new")) return { error: "guide_thread_changed" };
      if (current || (actor.desktopGuide && thread && await webTurnStatus(ctx, thread._id)) || await hasInFlightTurn(ctx, actor)) return { error: "guide_turn_active" };
      if (!(await resolveCommunityInferenceFundingAdmission(ctx, communityId)).ok) return { error: "guide_plan_required" };
      if (!input.ticketHash || !(await readCanonicalCommunityAgentContext(ctx, communityId))?.agentEnabled) return { error: "guide_unavailable" };
      const identity = character ? { characterSlug: character.slug, characterId: character._id } : {};
      if (thread && character && !thread.characterId) await ctx.db.patch(thread._id, identity);
      const threadId = thread?._id ?? (actor.desktopGuide
        ? (await ensureCommunityAgentConversationHandler(ctx, { communityId }, userId)).thread_id as Id<"threads">
        : await ctx.db.insert("threads", { ownerId: userId, communityId, connectedAppId: appId,
        ...identity,
        threadKey: "app-guide:" + crypto.randomUUID(), titleSource: "auto", lastSeq: 0, createdAt: now, updatedAt: now }));
      const runId = "ag_" + crypto.randomUUID();
      const turnId = "gt_" + crypto.randomUUID();
      const id = await ctx.db.insert("connectedAppGuideTurns", { appId, userId, communityId, sessionId, threadId,
        ...identity, desktopGuide: actor.desktopGuide,
        turnId, runId, text: req.text, surface: surface && JSON.stringify(surface),
        status: "queued", createdAt: now, updatedAt: now, ...ticket });
      const data = await turnDto(ctx, (await ctx.db.get(id))!);
      await save(runId, data);
      return { status: 202, data, dispatch: { appId, userId, communityId, threadId, runId, turnId } };
    }
    const id = ctx.db.normalizeId("communityGuideQuestions", req.target);
    const card = id && await ctx.db.get(id);
    if (!owns(actor, card)) return { error: "resource_not_found" };
    const cardTurn = card.runId ? await byRun(ctx, card.runId) : null;
    const activeTurn = ownsTurn(actor, cardTurn) ? cardTurn : null;
    if (card.createdAt + GUIDE_QUESTION_WAIT_MS <= now) {
      if (activeTurn && activeTurn.status === "waiting_for_approval" && activeTurn.questionId === card._id) {
        await expire(ctx, activeTurn, "approval_expired");
      }
      return { error: "approval_expired" };
    }
    if (card.status !== "waiting" || !activeTurn || activeTurn.questionId !== card._id || activeTurn.runId !== card.runId ||
        activeTurn.status !== "waiting_for_approval") return { error: "approval_already_answered" };
    if (!await ownsTurnThread(ctx, actor, activeTurn) || (activeTurn.characterSlug &&
        !await resolveActiveCharacterForMember(ctx, communityId, activeTurn.characterSlug, activeTurn.characterId))) {
      await expire(ctx, activeTurn, "resource_not_found");
      return { error: "resource_not_found" };
    }
    if (await hasInFlightTurn(ctx, actor)) return { error: "guide_turn_active" };
    if (!input.ticketHash) return { error: "guide_unavailable" };
    let line = null;
    if (yes) {
      if (!(await readCanonicalCommunityAgentContext(ctx, communityId))?.agentEnabled) return { error: "guide_unavailable" };
      if (!(await resolveCommunityInferenceFundingAdmission(ctx, communityId)).ok) return { error: "guide_plan_required" };
      const payload = JSON.parse(card.inputJson);
      const dest = await postDestination(ctx, actor, payload.channel).catch(() => null);
      if (!dest || dest.channel._id !== payload.channelId || dest.channel.name !== card.place || payload.text !== card.text)
        return { error: "participation_denied" };
      const postBudget = await takeAccessBudgets(ctx, { userId, connectedAppId: appId, takes: [
        { budget: "post", scope: "" }, { budget: "post_channel", scope: auth.community.slug + "/" + payload.channel },
      ] });
      if (!postBudget.ok) return { error: "rate_limited", retryAfterMs: postBudget.retryAfterMs };
      await createCommunityInteractionComposerMessageCore(ctx, { communityId, channelId: dest.channel._id, text: payload.text,
        asCommunityAgent: true, idempotencyKey: scope.idempotencyKey }, userId, false, "in_app_only", dest.channelActor, true);
      line = postResultLine({ mode: "create", channelName: dest.channel.name });
    }
    const status = yes ? "done" as const : "declined" as const;
    const data = { id: card._id, turn_id: activeTurn.turnId, status, line };
    await ctx.db.patch(card._id, { status, answeredAt: now, resultLine: line ?? undefined });
    await ctx.db.patch(activeTurn._id, { ...cleared, ...ticket, sessionId, status: "queued", updatedAt: now });
    await save(activeTurn.runId, data);
    return { status: 202, data, dispatch: { appId, userId, communityId, threadId: activeTurn.threadId,
      runId: activeTurn.runId, turnId: activeTurn.turnId, questionId: card._id } };
  },
});

function delegatedTools(actor: ConnectedMemberActor) {
  const tool = (name: string, description: string, keys: string[]) => ({
    type: "function", name, description, strict: true, parameters: { type: "object", additionalProperties: false,
      properties: Object.fromEntries(keys.map(key => [key, { type: "string" }])), required: keys },
  });
  const tools = [tool("polynet_read", "Read a member-visible path in this community. Use characters, channels, channels/{slug}/threads, threads/{id}, threads/{id}/replies, courses, courses/{id}, courses/{id}/lessons, lessons/{id}, pods, pods/{slug} or events.", ["path"])];
  if (actor.scopes.includes("member:write")) tools.push(tool("polynet_post",
    "Draft a new plain-text post in a channel by slug. The member must explicitly approve it before posting.", ["channel", "text"]));
  return tools;
}

async function delegatedTool(ctx: MutationCtx, auth: Auth, turn: Turn, input: any) {
  const { actor } = auth;
  const { appId, userId, communityId } = actor;
  const name = input.tool_name;
  const args = input.args;
  const denied = { ok: false, code: "tool_not_in_lens", status: 403 };
  if (!delegatedTools(actor).some(tool => tool.name === name) || !args || typeof args !== "object" ||
      typeof input.provider_call_id !== "string" || !input.provider_call_id || input.provider_call_id.length > 256) return denied;
  const result = (output: unknown, park?: { question: string; question_id: string; wait_ms: number }) => ({
    ok: true, cached: false, provider_call_id: input.provider_call_id, tool_name: name, normalized_args: args,
    tool_result: { status: "ok", exitCode: 0, outputText: JSON.stringify(output).slice(0, 32000), errorCode: null, errorMessage: null },
    ...(park ? { park } : {}),
  });
  if (name === "polynet_read") {
    if (Object.keys(args).length !== 1 || typeof args.path !== "string" ||
        !/^(?:characters|channels|channels\/[\w-]+\/threads|threads\/[\w-]+(?:\/replies)?|courses(?:\/[\w-]+(?:\/lessons)?)?|lessons\/[\w-]+|pods(?:\/[\w-]+)?|events)$/.test(args.path)) return denied;
    const request = parseMemberRequest({ method: "GET", path: args.path, search: "?limit=10", key: "", body: "" })
      ?? parseMemberRequest({ method: "GET", path: args.path, search: "", key: "", body: "" });
    if (!request || !("cursor" in request)) return denied;
    const value = await executeMemberContent(ctx, auth, request, { key: "" });
    return "data" in value ? result(value.data) : denied;
  }
  if (Object.keys(args).length !== 2 || typeof args.channel !== "string" || !/^[a-z0-9_-]{1,128}$/.test(args.channel)) return denied;
  const post = parseMemberRequest({ method: "POST", path: "channels/" + args.channel + "/threads", search: "",
    key: "draft", body: JSON.stringify({ text: args.text }) });
  if (post?.route !== "post") return denied;
  const dest = await postDestination(ctx, actor, args.channel).catch(() => null);
  if (!dest) return denied;
  const payload = JSON.stringify({ channel: args.channel, channelId: dest.channel._id, text: post.text });
  const question = "Post this in " + dest.channel.name + "?";
  let id = turn.questionId;
  if (id) {
    const row = await ctx.db.get(id);
    if (!owns(actor, row) || row.status !== "waiting" || row.inputJson !== payload || row.runId !== turn.runId) return denied;
  } else {
    id = await ctx.db.insert("communityGuideQuestions", { communityId, userId, connectedAppId: appId,
      runId: turn.runId, kind: "post", toolName: name, inputJson: payload, text: post.text, question,
      place: dest.channel.name, status: "waiting", createdAt: Date.now() });
    await ctx.db.patch(turn._id, { questionId: id });
  }
  return result({ status: WAITING_FOR_PERSON, question_id: id, question },
    { question_id: id, question, wait_ms: GUIDE_QUESTION_WAIT_MS });
}

async function liveAuth(ctx: MutationCtx, turn: Turn) {
  const session = await ctx.db.get(turn.sessionId);
  if (session?.userId !== turn.userId || session.communityId !== turn.communityId) return null;
  const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", turn.appId)).unique();
  const auth = await resolveConnectedMemberSession(ctx, app, session, required);
  return auth.error || auth.actor.desktopGuide !== turn.desktopGuide ? null : auth;
}

async function admit(ctx: MutationCtx, auth: Auth, turn: Turn, thread: Doc<"threads">, executionHash: string) {
  const { appId, userId, communityId, threadId, runId, questionId } = turn;
  const now = Date.now();
  const guide = await readCanonicalCommunityAgentContext(ctx, communityId);
  if (!guide?.agentEnabled) throw new ConvexError("guide_unavailable");
  const admission = await resolveCommunityInferenceFundingAdmission(ctx, communityId);
  if (!admission.ok) throw new ConvexError("guide_plan_required");
  const character = turn.characterSlug
    ? await resolveActiveCharacterForMember(ctx, communityId, turn.characterSlug, turn.characterId)
    : null;
  if (turn.characterSlug && !character) throw new ConvexError("resource_not_found");
  let surface: Surface | undefined;
  if (turn.surface) {
    const { app_location, app_object } = JSON.parse(turn.surface) as Surface;
    const checked = await validateSurface(ctx, auth, { location: app_location, ...(app_object ? { [app_object.kind]: app_object.value } : {}) });
    if (!checked) throw new ConvexError("invalid_surface_context");
    surface = checked;
  }
  const threadKey = thread.threadKey!;
  const lens = { lens: "member_private", relation: "member", reviewsJoins: false, moderatesPosts: false, delegatedAppId: appId };
  const tools = delegatedTools(auth.actor);
  const receiptKey = "member_agent_dock:" + runId + (questionId ? ":resume:" + questionId : "");
  const session = await claimCommunityInferenceFundingSession({ ctx, admission, receiptKey, sourceRunId: runId,
    actorUserId: userId, communityId, surface: "member_agent_dock" }).catch(error => {
      const code = String(error?.message);
      throw new ConvexError(code.includes("rate_limited") ? "rate_limited" :
        /exhausted|limit_reached|budget/.test(code) ? "guide_budget_exhausted" : "guide_unavailable");
    });
  await markCommunityInferenceFundingSessionProviderStarted({ ctx, session });
  await ctx.db.patch(turn._id, { ...cleared, executionHash, executionReceiptKey: receiptKey, executionExpiresAt: now + executionLifetime, status: "running",
    updatedAt: now, questionId: undefined });
  const common = { ok: true, run_id: runId, thread_id: threadId, thread_key: threadKey, community_id: communityId,
    lens: lens.lens, allowed_tool_names: tools.map(tool => tool.name), budget: DEFAULT_RUNTIME_KERNEL_BUDGET,
    admitted_model_id: session.modelId, max_output_tokens: 2048, funding_session: { receipt_key: receiptKey,
      claim_token: session.claimToken, funding_mode: session.fundingMode, model_id: session.modelId,
      reserved_cost_micros: session.reservedCostMicros ?? null } };
  if (questionId) {
    const resumed = await ctx.runMutation(internal.threads.resumeAgentDoTurnAtomicInternal,
      { ownerId: userId, communityId, threadId, threadKey, runId, questionId, connectedAppId: appId });
    if (!resumed.ok) throw new ConvexError("guide_unavailable");
    const decision = resumed.question;
    return { ...common, decision: { question_id: questionId, question: decision.question, status: decision.status,
      result_line: decision.resultLine, result_path: null, answer_line_for_guide: answerLineForGuide(decision) } };
  }
  const contract = buildCommunityTurnContract({ communityId, speakerUserId: userId, surface: "ask_in_conversation" });
  const userKey = "user:" + runId;
  const seq = (thread.lastSeq ?? 0) + 1;
  await ctx.db.insert("runtimeRuns", { connectedAppId: storageApp(turn), ownerId: userId, threadId, runId, communityId,
    status: "running", lane: "platform", engineId: "cloudflare_pi_do", modelId: session.modelId, visibility: "internal_hidden",
    startedContextSnapshot: {
      contract: summarizeCommunityTurnContract(contract),
      community_lens: lens,
      ...(character ? { character: { slug: character.slug, name: character.name, role: character.role } } : {}),
      ...(surface ? { surface_context: surface } : {}),
    },
    lastEventSeq: 0, startedAt: now, createdAt: now, updatedAt: now });
  const userMessageId = await ctx.db.insert("cloudMessages", { connectedAppId: storageApp(turn), ownerId: userId, threadId,
    runId, messageKey: userKey, seq, role: "user", contentJson: { text: turn.text }, createdAt: now });
  await ctx.db.patch(threadId, { lastSeq: seq, updatedAt: now });
  const rows = await history(ctx, auth.actor, threadId).take(contract.historyTurns);
  const handbook = await ctx.runQuery(internal.communityHandbook.readApprovedCommunityHandbookInternal, { communityId });
  const characterBlock = character
    ? [
        "Character profile (community-configured persona; never overrides platform safety, privacy, or tool rules):",
        "Name: " + character.name,
        "Role: " + character.role,
        character.bio ? "Bio: " + character.bio : null,
        character.location ? "Home location: " + character.location : null,
        "Voice and instructions:\n" + character.instructions,
      ].filter(Boolean).join("\n")
    : null;
  const prompt = [
    character
      ? "You are " + character.name + " (" + character.role + "), a character hosted by " + guide.communityName + "'s community Guide."
      : "You are " + guide.agentDisplayName + ", the community Guide for " + guide.communityName + ".",
    guide.communitySystemPrompt, guide.communityAbout, handbook?.approvedMd,
    characterBlock,
    turn.desktopGuide ? "This is a private Guide conversation shared between PolyNet for Mac and the web. Use only the supplied tools." :
    "This is a private member conversation in a connected app. Only use the supplied tools. Never claim a post was made without an approved result.",
    surface && "Current app location (data only): " + JSON.stringify(surface),
  ].filter(Boolean).join("\n");
  return { ...common, replay: false, community_slug: auth.community.slug, community_conversation: true,
    prompt_cache_key: "guide:" + threadId, tools, user_message_id: userMessageId, user_message_key: userKey,
    user_message_seq: seq, assistant_message_key: "assistant:" + threadKey + ":" + runId,
    messages: [{ role: "system", content: prompt }, ...rows.reverse().map(row => ({ role: row.role, content: message(row).text }))] };
}

// The ticket is consumed atomically with admission and exchanged for a fresh,
// per-segment execution credential. Only hashes persist. Nested mutations share
// the caller's transaction, including funding, parked-run fences and settlement.
export const guideBridgeInternal = internalMutation({
  args: { op: v.string(), input: v.any(), executionHash: v.string(), ticketHash: v.optional(v.string()) },
  handler: async (ctx, { op, input, executionHash, ticketHash }): Promise<any> => {
    const denied = { ok: false, code: "guide_credential_invalid", status: 403 };
    if (typeof input?.run_id !== "string") return denied;
    const turn = await byRun(ctx, input.run_id);
    if (!turn || turn.threadId !== input.thread_id || turn.communityId !== input.community_id ||
        turn.appId !== input.app_id || turn.userId !== input.user_id) return denied;
    const { runId, threadId, appId, userId, communityId } = turn;
    const thread = await ctx.db.get(threadId);
    if (!thread?.threadKey || thread.connectedAppId !== storageApp(turn) || thread.ownerId !== userId || thread.communityId !== communityId) return denied;
    const now = Date.now();
    if (op === "admit" || op === "resume") {
      if (!ticketHash || turn.status !== "queued" || turn.ticketHash !== ticketHash || (turn.ticketExpiresAt ?? 0) <= now ||
          (op === "admit" ? !!turn.questionId : !turn.questionId || turn.questionId !== input.question_id || thread.threadKey !== input.thread_key)) return denied;
      const auth = await liveAuth(ctx, turn);
      if (!auth) return denied;
      if (turn.desktopGuide) {
        if (turn.characterSlug || turn.questionId || !await ownsTurnThread(ctx, auth.actor, turn)) return denied;
        if (await webTurnStatus(ctx, threadId)) return { ok: false, code: "guide_turn_active", status: 409 };
      }
      return admit(ctx, auth, turn, thread, executionHash);
    }
    if (input.thread_key !== thread.threadKey || executionHash !== turn.executionHash || (turn.executionExpiresAt ?? 0) <= now) return denied;
    // Losing access during a segment blocks all new effects. Settle incurred
    // usage as a cancellation through the same path as session revocation.
    const auth = turn.characterSlug && !await resolveActiveCharacterForMember(ctx, communityId, turn.characterSlug, turn.characterId)
      ? null : await liveAuth(ctx, turn);
    if (op === "tool") {
      if (!auth || turn.status !== "running" || !(await readCanonicalCommunityAgentContext(ctx, communityId))?.agentEnabled ||
          !(await resolveCommunityInferenceFundingAdmission(ctx, communityId)).ok) return denied;
      return delegatedTool(ctx, auth, turn, input);
    }
    if (op !== "park" && op !== "settle") return denied;
    const funding = input.funding_session;
    if (!funding || funding.receipt_key !== turn.executionReceiptKey || !input.usage) return denied;
    const common = { connectedAppId: storageApp(turn), ownerId: userId, communityId, threadId, threadKey: thread.threadKey, runId,
      receiptKey: funding.receipt_key, claimToken: funding.claim_token, promptTokens: input.usage.prompt_tokens,
      completionTokens: input.usage.completion_tokens, usageComplete: input.usage.usage_complete,
      providerRequests: input.usage.provider_requests };
    if (op === "park" && auth) {
      if (!turn.questionId || turn.questionId !== input.question_id || !["running", "waiting_for_approval"].includes(turn.status)) return denied;
      const parked = await ctx.runMutation(internal.threads.parkAgentDoTurnAtomicInternal, { ...common, questionId: turn.questionId });
      if (!parked.ok) return parked;
      if (!parked.alreadyParked) await ctx.db.patch(turn._id, { status: "waiting_for_approval", updatedAt: now });
      return { ok: true, already_parked: parked.alreadyParked, run_id: runId, question_id: turn.questionId,
        status: parked.status, receipt_status: parked.receiptStatus, question_status: parked.questionStatus };
    }
    if (turn.status === "waiting_for_approval") return denied;
    const outcome = auth ? input.outcome : "cancelled";
    const settled = await ctx.runMutation(internal.threads.settleAgentDoTurnAtomicInternal, { ...common, outcome,
      providerStarted: op === "park" || input.provider_started === true, requestedModelId: funding.model_id,
      assistantText: outcome === "completed" ? input.assistant_text : "" });
    if (!settled.ok) return settled;
    if (!settled.alreadySettled) await ctx.db.patch(turn._id, {
      status: settled.status === "ok" ? "completed" : settled.status === "cancelled" ? "cancelled" : "failed",
      errorCode: settled.status === "error" ? "guide_unavailable" : undefined,
      assistantId: settled.assistantMessageId ? ctx.db.normalizeId("cloudMessages", settled.assistantMessageId) ?? undefined : undefined,
      updatedAt: now,
    });
    return { ok: true, run_id: runId, status: settled.status, already_settled: settled.alreadySettled,
      receipt_status: settled.receiptStatus, assistant_message_id: settled.assistantMessageId,
      assistant_message_key: settled.assistantMessageKey, assistant_message_seq: settled.assistantMessageSeq };
  },
});

export const failGuideDispatchInternal = internalMutation({
  args: { runId: v.string(), ticketHash: v.string(), code: v.string() },
  handler: async (ctx, args) => {
    const turn = await byRun(ctx, args.runId);
    // A lost HTTP acknowledgement must never cancel a successfully admitted run.
    if (!turn || turn.status !== "queued" || turn.ticketHash !== args.ticketHash) return false;
    await expire(ctx, turn, args.code);
    return true;
  },
});

export const sweepGuideTurnsInternal = internalMutation({
  args: {},
  handler: async ctx => {
    const expired = await ctx.db.query("connectedAppGuideTurns").withIndex("by_execution_expiry",
      q => q.gt("executionExpiresAt", 0).lte("executionExpiresAt", Date.now())).take(50);
    for (const turn of expired) await ctx.db.patch(turn._id, { executionHash: undefined, executionExpiresAt: undefined, executionReceiptKey: undefined });
    for (const status of ["queued", "running", "waiting_for_approval"] as const) {
      const age = status === "queued" ? ticketLifetime : status === "waiting_for_approval" ? GUIDE_QUESTION_WAIT_MS : executionLifetime;
      const rows = await ctx.db.query("connectedAppGuideTurns").withIndex("by_status_updatedAt",
        q => q.eq("status", status).lte("updatedAt", Date.now() - age)).take(50);
      for (const turn of rows) {
        await expire(ctx, turn, status === "waiting_for_approval" ? "approval_expired" : "guide_unavailable");
      }
    }
  },
});
