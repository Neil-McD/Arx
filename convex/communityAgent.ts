import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { resolveCommunityChannelActor } from "./communityChannelAccess";
import { listAuthorizedCommunityChannelPage } from "./communityChannelCore";
import {
  resolveAuthenticatedActorByTrustedSubject,
} from "./authActor";
import {
  type CommunityAgentConfigLike,
  getCommunityAndMembership,
  requireCommunityManager,
  resolveCommunityAccessBundle,
  resolveUserIdForAuthenticatedRequest,
  toIsoString,
} from "./communityCore";
import { derivePolynetHumanAuthority } from "../shared/polynetAuthority";
import { resolveLens, TALK_LENS_ANSWERS_MAX, type TalkLens } from "../shared/lens";
import { answerLineForGuide } from "../shared/guideQuestions";
import { resolveCommunitySettingsRevision } from "./communityLifecycle";
import { communityWideEvents } from "./communityEventAudience";
import {
  AGENT_SOUL_MAX_CHARS,
  DEFAULT_COMMUNITY_SOUL_MD,
  cleanAgentSoulText,
  validateAgentSoulWrite,
} from "../shared/agentSoul";
import { communityScopeKey, memoryIndexFor, notesByUpdated } from "./communityNotesStore";

function normalizeCommunitySystemPrompt(raw: unknown): string {
  const prompt = String(raw ?? "").trim();
  return prompt.slice(0, 40_000);
}

function mapCommunityAgentConfigRow(row: CommunityAgentConfigLike) {
  return {
    id: String(row._id),
    community_id: String(row.communityId),
    landing_json: row.landingJson ?? null,
    community_system_prompt: row.systemPrompt,
    system_prompt: row.systemPrompt,
    updated_at: toIsoString(row.updatedAt),
  };
}

async function listCommunityAgentConfigRows(ctx: any, communityId: any): Promise<CommunityAgentConfigLike[]> {
  return (await ctx.db
    .query("communityAgentConfigs" as any)
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId))
    .collect()) as CommunityAgentConfigLike[];
}

function selectPrimaryCommunityAgentConfigRow(
  rows: CommunityAgentConfigLike[],
): CommunityAgentConfigLike | null {
  if (rows.length === 0) return null;
  return rows
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0] ?? null;
}

async function pruneCommunityAgentConfigRows(
  ctx: any,
  rows: CommunityAgentConfigLike[],
  keepId: any,
): Promise<void> {
  for (const row of rows) {
    if (String(row._id) === String(keepId)) continue;
    await ctx.db.delete(row._id as any);
  }
}

async function resolveRuntimeCommunityPromptContextForUser(args: {
  ctx: any;
  userId: any;
  communityId: any;
}) {
  const { community, membership } = await getCommunityAndMembership({
    ctx: args.ctx,
    communityId: args.communityId,
    userId: args.userId,
  });
  const access = await resolveCommunityAccessBundle({
    ctx: args.ctx,
    community,
    membership,
    userId: args.userId,
  });
  // The private talk's lens, from the same authority the executor checks
  // every call against (shared/lens.ts).
  const authority = derivePolynetHumanAuthority({ access, principalKind: "community_agent_for_member" });
  if (!access.can_enter_community || !authority) {
    throw new Error("community_entitlement_required");
  }
  const lens = resolveLens({ principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock", authority });
  if (lens.name !== "member_private" && lens.name !== "builder_private") throw new Error("community_entitlement_required");
  // What the person answered to the guide's questions in the last half hour
  // (convex/communityGuideQuestions.ts), so it knows what was done.
  const answered = await args.ctx.db.query("communityGuideQuestions")
    .withIndex("by_community_user_answeredAt", (q: any) => q.eq("communityId", args.communityId).eq("userId", args.userId).gt("answeredAt", Date.now() - 30 * 60 * 1000))
    .order("desc").take(20);
  const answers = answered
    // The guide's own questions: not what the person's own AI asked about.
    .filter((row: any) => row.connectedAppId === undefined && !row.dropped && !row.ownAiApp && (row.status === "done" || row.status === "declined" || row.status === "failed"))
    .slice(0, TALK_LENS_ANSWERS_MAX).reverse()
    .map((row: any) => answerLineForGuide({ question: row.question, status: row.status, resultLine: row.resultLine ?? null }));
  // The community stores no time zone of its own, so it is the zone its most
  // recent event was set in (not a pod's call): the guide reads "7am Saturday"
  // in it. None yet: no zone, and the guide works in UTC as before. A hundred
  // are read so a run of pod calls doesn't hide the last community-wide one.
  const recentEvents = await args.ctx.db.query("communityEvents")
    .withIndex("by_community", (q: any) => q.eq("communityId", args.communityId)).order("desc").take(100);
  const timeZone: string | undefined = communityWideEvents<any>(recentEvents).find((event) => validTimeZone(event.timezone))?.timezone;
  const communityLens: TalkLens = { lens: lens.name, relation: authority.relation, ...(answers.length > 0 ? { answers } : {}),
    ...(timeZone ? { timeZone } : {}) };
  const config = selectPrimaryCommunityAgentConfigRow(
    await listCommunityAgentConfigRows(args.ctx, args.communityId),
  );
  const communityName = String(community.name ?? "").trim() || String(community.slug ?? "").trim() || null;
  const communitySlug = String(community.slug ?? "").trim() || null;
  const communityOneLiner = String(community.oneLiner ?? "").trim() || null;
  const communityAbout = String(community.about ?? "").trim() || null;
  // The member's map: shared channels they can read (private rooms stay discoverable via channels/).
  let communityChannels: Array<{ slug: string; name: string }> = [];
  try {
    const actor = await resolveCommunityChannelActor({ ctx: args.ctx, communityId: args.communityId, userId: args.userId });
    const page = await listAuthorizedCommunityChannelPage({
      ctx: args.ctx, communityId: args.communityId, actor, section: "shared",
      paginationOpts: { cursor: null, numItems: 20 },
    });
    communityChannels = page.page
      .map((channel: any) => ({ slug: String(channel.slug ?? "").trim(), name: String(channel.name ?? "").trim() }))
      .filter((channel) => channel.slug);
  } catch {
    // The map is a shortcut; the agent can still list channels/.
  }
  return {
    community_id: String(args.communityId),
    community_name: communityName,
    community_slug: communitySlug,
    community_one_liner: communityOneLiner,
    community_about: communityAbout,
    community_channels: communityChannels,
    community_system_prompt: config?.systemPrompt ?? null,
    community_lens: communityLens,
    // For a settings change the guide makes: the revision as it is now
    // (convex/agentTools.ts), so the guide never has to find it.
    community_settings_revision: resolveCommunitySettingsRevision(community),
    system_prompt: config?.systemPrompt ?? null,
  };
}

function validTimeZone(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim() || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

// Whether this community's agent is on (docs/specs/community-agent-gateway-v0.md,
// "AI on and off"): the owner has not switched it off and the Agent plan is
// paid. Anyone in the community may ask; pages show the guide only when it is.
export const getCommunityAgentConfig = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    (args as { userId?: any }).userId = userId;
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const row = selectPrimaryCommunityAgentConfigRow(await listCommunityAgentConfigRows(ctx, args.communityId));
    return row ? mapCommunityAgentConfigRow(row) : null;
  },
});

export const saveCommunityAgentConfig = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    landingJson: v.optional(v.any()),
    communitySystemPrompt: v.optional(v.string()),
    systemPrompt: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    (args as { userId?: any }).userId = userId;
    const nowMs = args.nowMs ?? Date.now();
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const nextCommunitySystemPrompt = normalizeCommunitySystemPrompt(
      args.communitySystemPrompt ?? args.systemPrompt,
    );
    const rows = await listCommunityAgentConfigRows(ctx, args.communityId);
    const existing = selectPrimaryCommunityAgentConfigRow(rows);

    if (existing) {
      await ctx.db.patch(existing._id as any, {
        landingJson: args.landingJson ?? null,
        systemPrompt: nextCommunitySystemPrompt,
        updatedAt: nowMs,
      });
      await pruneCommunityAgentConfigRows(ctx, rows, existing._id);
      const updated = (await ctx.db.get(existing._id as any)) as CommunityAgentConfigLike | null;
      if (!updated) throw new Error("community_agent_config_not_found");
      return mapCommunityAgentConfigRow(updated);
    }

    const id = await ctx.db.insert("communityAgentConfigs" as any, {
      communityId: args.communityId,
      landingJson: args.landingJson ?? null,
      systemPrompt: nextCommunitySystemPrompt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const created = (await ctx.db.get(id as any)) as CommunityAgentConfigLike | null;
    if (!created) throw new Error("community_agent_config_create_failed");
    return mapCommunityAgentConfigRow(created);
  },
});

// The community agent's instructions, for a manager's own AI (the MCP).
export const readCommunityAgentInstructionsForTrustedManagerInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const row = selectPrimaryCommunityAgentConfigRow(await listCommunityAgentConfigRows(ctx, args.communityId));
    return { instructions: row?.systemPrompt ?? "" };
  },
});

// A person's own AI rewriting the community agent's instructions (the MCP):
// owners and admins, as in Studio. Only the instructions change.
export const setCommunityAgentInstructionsForTrustedUserInternal = internalMutation({
  args: { userId: v.id("users"), communityId: v.id("communities"), text: v.string() },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const systemPrompt = normalizeCommunitySystemPrompt(args.text);
    const rows = await listCommunityAgentConfigRows(ctx, args.communityId);
    const existing = selectPrimaryCommunityAgentConfigRow(rows);
    if (existing) {
      await ctx.db.patch(existing._id as any, { systemPrompt, updatedAt: nowMs });
      await pruneCommunityAgentConfigRows(ctx, rows, existing._id);
    } else {
      await ctx.db.insert("communityAgentConfigs" as any, {
        communityId: args.communityId, landingJson: null, systemPrompt, createdAt: nowMs, updatedAt: nowMs,
      });
    }
    return { instructions: systemPrompt };
  },
});

export const resolveRuntimeCommunityPromptContextInternal = internalQuery({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.string(),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const actor = await resolveAuthenticatedActorByTrustedSubject({
      ctx,
      authSubject: args.authSubject,
      userId: args.userId,
    });
    return await resolveRuntimeCommunityPromptContextForUser({
      ctx,
      communityId: args.communityId,
      userId: actor.dbUserId,
    });
  },
});

export const readCommunitySoulInternal = internalQuery({
  args: { communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const row = selectPrimaryCommunityAgentConfigRow(
      await listCommunityAgentConfigRows(ctx, args.communityId),
    ) as any;
    const custom = cleanAgentSoulText(row?.communitySoulMd);
    return {
      body: custom || DEFAULT_COMMUNITY_SOUL_MD,
      isDefault: !custom,
      updatedAt: row?.communitySoulUpdatedAt ?? null,
      updatedBy: row?.communitySoulUpdatedBy ?? null,
    };
  },
});

export const updateCommunitySoulFromReviewInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    soulMd: v.string(),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const validated = validateAgentSoulWrite(args.soulMd);
    if (!validated.ok) return validated;
    const rows = await listCommunityAgentConfigRows(ctx, args.communityId);
    const existing = selectPrimaryCommunityAgentConfigRow(rows) as any;
    if (existing) {
      await ctx.db.patch(existing._id, {
        communitySoulMd: validated.soulMd,
        communitySoulUpdatedAt: args.nowMs,
        communitySoulUpdatedBy: "guide",
        updatedAt: args.nowMs,
      });
      await pruneCommunityAgentConfigRows(ctx, rows, existing._id);
    } else {
      await ctx.db.insert("communityAgentConfigs" as any, {
        communityId: args.communityId,
        landingJson: null,
        systemPrompt: "",
        communitySoulMd: validated.soulMd,
        communitySoulUpdatedAt: args.nowMs,
        communitySoulUpdatedBy: "guide",
        createdAt: args.nowMs,
        updatedAt: args.nowMs,
      });
    }
    return { ok: true as const, soulMd: validated.soulMd };
  },
});

async function buildCommunitySoulMemoryView(ctx: any, communityId: any) {
  const scope = communityScopeKey(communityId);
  const [configRows, indexRow, noteRows] = await Promise.all([
    listCommunityAgentConfigRows(ctx, communityId),
    memoryIndexFor(ctx, scope),
    notesByUpdated(ctx, scope).order("desc").take(80),
  ]);
  // All rows in `communityNotes` are live (removed notes move to `communityNoteRemovals`).
  const primary = selectPrimaryCommunityAgentConfigRow(configRows) as any;
  const customSoul = cleanAgentSoulText(primary?.communitySoulMd);
  return {
    soul_md: customSoul || DEFAULT_COMMUNITY_SOUL_MD,
    soul_is_default: !customSoul,
    soul_updated_at: primary?.communitySoulUpdatedAt ?? null,
    soul_updated_by: primary?.communitySoulUpdatedBy ?? null,
    soul_max_chars: AGENT_SOUL_MAX_CHARS,
    memory_summary_md: String(indexRow?.bodyMd ?? "").trim(),
    memory_note_count: noteRows.length,
    memory_updated_at: indexRow?.updatedAt ?? noteRows[0]?.updatedAt ?? null,
  };
}

export const getCommunityGuideSoulAndMemory = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityManager({ ctx, communityId: args.communityId, userId });
    return await buildCommunitySoulMemoryView(ctx, args.communityId);
  },
});

export const saveCommunityGuideSoul = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    soulMd: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityManager({ ctx, communityId: args.communityId, userId });
    const nowMs = Date.now();
    const rows = await listCommunityAgentConfigRows(ctx, args.communityId);
    const existing = selectPrimaryCommunityAgentConfigRow(rows) as any;
    if (args.soulMd === null) {
      if (existing) {
        await ctx.db.patch(existing._id, {
          communitySoulMd: undefined,
          communitySoulUpdatedAt: nowMs,
          communitySoulUpdatedBy: "founder",
          updatedAt: nowMs,
        });
        await pruneCommunityAgentConfigRows(ctx, rows, existing._id);
      }
      return await buildCommunitySoulMemoryView(ctx, args.communityId);
    }
    const validated = validateAgentSoulWrite(args.soulMd);
    if (!validated.ok) throw new Error(validated.code);
    if (existing) {
      await ctx.db.patch(existing._id, {
        communitySoulMd: validated.soulMd,
        communitySoulUpdatedAt: nowMs,
        communitySoulUpdatedBy: "founder",
        updatedAt: nowMs,
      });
      await pruneCommunityAgentConfigRows(ctx, rows, existing._id);
    } else {
      await ctx.db.insert("communityAgentConfigs" as any, {
        communityId: args.communityId,
        landingJson: null,
        systemPrompt: "",
        communitySoulMd: validated.soulMd,
        communitySoulUpdatedAt: nowMs,
        communitySoulUpdatedBy: "founder",
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }
    return await buildCommunitySoulMemoryView(ctx, args.communityId);
  },
});

