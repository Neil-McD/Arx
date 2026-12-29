/// <reference types="vite/client" />

import { buildCommunityNoteSearchText } from "../shared/communityNotes";
import { BUDGET_LIMITS } from "../shared/operationCatalog";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import { afterEach, expect, test, vi } from "vitest";
import { completeCanonicalOperationReceiptInternal } from "./polynetCanonicalReceipts";
import { COMMUNITY_JOIN_REAPPLY_COOLDOWN_MS, ensurePendingCommunityJoinRequest } from "./communityJoinRequestCore";
afterEach(() => {vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();});

import { api, internal } from "./_generated/api";
import { fitJsonDocument, executePolynetCanonicalTool } from "./polynetCanonicalExecutor";
import { POLYNET_CANONICAL_TOOL_DEFINITIONS } from "../shared/polynetCanonicalToolContract";
import { runAgentTool } from "./agentTools";
import schema from "./schema";
import { formatCommunityEventZonedDateTime } from "../shared/communityEventTime";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { buildCommunityFunnelContentTestFixture } from "../scripts/community_funnel_test_fixture";
import { renderCommunityMemberSelfContext } from "../shared/communityMemberSelfContext";
import { lensCalls, lensReads, resolveLens, type LensAction, type LensView } from "../shared/lens";

const selfContextPath = "/communities/canonical-community/members/me/context.md";
test("retired integration paths are not found", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const ctx = executionContext(t.withIdentity({ subject: f.memberSubject }));
  const read = await runAgentTool({ ctx, userId: f.memberId, authSubject: f.memberSubject,
    runId: "integration-retired", toolCallId: "integration-call", communityId: f.communityId,
    communityBoundConversation: true, toolName: "polynet_read" as const,
    args: { path: "/communities/canonical-community/integrations/hubspot/contacts/123" },
    evidenceSurface: "member_agent_dock" as const });
  expect(read.status).toBe("error");
  expect(JSON.stringify(read)).toContain("semantic_not_found");
});

test("scoped interactive harness reads member context without gaining builder or platform access", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const execute = (path: string) => runAgentTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), userId: f.memberId, authSubject: f.memberSubject, runId: "scoped-tools", communityId: f.communityId, communityBoundConversation: true, toolName: "polynet_read", args: { path }, evidenceSurface: "member_agent_dock" });
  expect((await execute(selfContextPath)).status).toBe("ok");
  const root = await runAgentTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), userId: f.memberId, authSubject: f.memberSubject, runId: "scoped-root", communityId: f.communityId, communityBoundConversation: true, toolName: "polynet_list", args: { path: "/" }, evidenceSurface: "member_agent_dock" });
  expect(root.status, root.outputText || root.errorMessage || undefined).toBe("ok");
  expect((await execute("/communities/canonical-community/builder/workflow-members/")).status).toBe("error");
  expect((await execute("/members/me/context.md")).status).toBe("error");
  expect((await runAgentTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), userId: f.memberId, authSubject: f.memberSubject, runId: "wrong-mount", communityId: "other-community", communityBoundConversation: true, toolName: "polynet_read", args: { path: selfContextPath }, evidenceSurface: "member_agent_dock" })).errorCode).toBe("community_context_mismatch");
});

test.each(["community_agent_for_member", "external_mcp"] as const)("%s discovers and reads its own community context without writing state", async (principalKind) => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const ctx = executionContext(t.withIdentity({ subject: f.memberSubject }));
  const execute = (toolName: "polynet_list" | "polynet_read", path: string) => executePolynetCanonicalTool({
    ctx, authSubject: f.memberSubject, userId: f.memberId, principalKind,
    evidenceSurface: principalKind === "community_agent_for_member" ? "member_agent_dock" : "external_mcp", toolName, input: { path },
  });
  const snapshot = () => t.run(async (ctx) => ({
    memberships: await ctx.db.query("communityMemberships").collect(),
    facts: await ctx.db.query("memberFacts").collect(),
  }));
  const before = await snapshot();
  const directory = await execute("polynet_list", "/communities/canonical-community/members/");
  expect(directory, JSON.stringify(directory)).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([
    expect.objectContaining({ path: "/communities/canonical-community/members/me/", kind: "directory" }),
  ]) } });
  expect(await execute("polynet_list", "/communities/canonical-community/members/me/")).toMatchObject({
    ok: true, value: { writable: false, entries: [expect.objectContaining({ path: selfContextPath }),
      expect.objectContaining({ path: "/communities/canonical-community/members/me/memory.md", type: "personal_memory" }),
      expect.objectContaining({ path: "/communities/canonical-community/members/me/soul.md", type: "personal_soul" })] },
  });
  const read = await execute("polynet_read", selfContextPath);
  expect(read.ok).toBe(true);
  if (!read.ok) throw new Error(read.code);
  const context = JSON.parse(String(read.value.body).split("\n").slice(-1)[0]);
  expect(context).toMatchObject({ user_id: f.memberId, community_id: f.communityId,
    role: "member", display_name: "canonical-member", approved_community_context: [],
  });
  expect(context).not.toHaveProperty("workflow");
  expect(context.membership_id).toBeTruthy();
  expect(Number.isFinite(Date.parse(context.read_at))).toBe(true);
  expect(read.value.body).not.toContain("other-community");
  expect(await snapshot()).toEqual(before);
});

test("self context excludes private, other-member, other-community, and unapproved facts", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  await t.run(async (ctx) => {
    const base = { userId: f.memberId, communityId: f.communityId, kind: "goal" as const,
      body: "Shared goal A", provenance: "form_answer" as const, consentState: "approved" as const,
      confidence: 1, evidenceRefs: [], stalenessScore: 0, createdByActorType: "member" as const,
      version: 1, createdAt: 100, updatedAt: 100 };
    await ctx.db.insert("memberFacts", base);
    await ctx.db.insert("memberFacts", { ...base, communityId: f.otherCommunityId, body: "Shared goal B" });
    await ctx.db.insert("memberFacts", { ...base, communityId: undefined, body: "PRIVATE_PLATFORM" });
    await ctx.db.insert("memberFacts", { ...base, userId: f.ownerId, body: "OTHER_MEMBER" });
    await ctx.db.insert("memberFacts", { ...base, provenance: "observed_behavior", body: "INTERNAL_OBSERVATION" });
    for (const consentState of ["pending", "rejected", "retracted", "superseded", "agent_internal"] as const) {
      await ctx.db.insert("memberFacts", { ...base, consentState, body: `SECRET_${consentState}` });
    }
    await ctx.db.insert("communityMemberships", { communityId: f.otherCommunityId, userId: f.memberId,
      role: "member", state: "active", accessSource: "free_grant", createdAt: 100, updatedAt: 100 });
  });
  const actor = t.withIdentity({ subject: f.memberSubject });
  for (const [communityId, body] of [[f.communityId, "Shared goal A"], [f.otherCommunityId, "Shared goal B"]] as const) {
    const result = await actor.query(internal.communityCapabilityContext.resolveCommunityMemberSelfContextInternal,
      { authSubject: f.memberSubject, userId: f.memberId, communityId });
    expect(result).toMatchObject({ ok: true, context: { community_id: communityId,
      approved_community_context: [expect.objectContaining({ body, provenance: "form_answer" })] } });
  }
});

test.each(["spoof_user", "spoof_subject", "revoked", "duplicate_membership", "other_community"])("self context fails closed for %s", async (failure) => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  await t.run(async (ctx) => {
    const membership = (await ctx.db.query("communityMemberships").first())!;
    if (failure === "revoked") await ctx.db.patch(membership._id, { state: "lapsed" });
    if (failure === "duplicate_membership") {
      const { _id, _creationTime, ...row } = membership;
      await ctx.db.insert("communityMemberships", row);
    }
  });
  const result = await t.withIdentity({ subject: f.memberSubject }).query(
    internal.communityCapabilityContext.resolveCommunityMemberSelfContextInternal,
    { authSubject: failure === "spoof_subject" ? f.ownerSubject : f.memberSubject,
      userId: failure === "spoof_user" ? f.ownerId : f.memberId,
      communityId: failure === "other_community" ? f.otherCommunityId : f.communityId });
  expect(result).toEqual({ ok: false, code: "semantic_not_found", message: "Semantic path not found or not accessible." });
});

test("community agent cannot discover or read sponsor self context; owner self has no synthetic membership", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const actor = t.withIdentity({ subject: f.ownerSubject });
  const owner = await actor.query(internal.communityCapabilityContext.resolveCommunityMemberSelfContextInternal,
    { authSubject: f.ownerSubject, userId: f.ownerId, communityId: f.communityId });
  // No membership row is made up for the owner; they have been here since they made the community.
  const made = await t.run(async (ctx) => (await ctx.db.get(f.communityId as any) as any).createdAt);
  expect(owner).toMatchObject({ ok: true, context: { role: "owner", membership_id: null, joined_at: new Date(made).toISOString() } });
  for (const [toolName, path] of [
    ["polynet_list", "/communities/canonical-community/members/"],
    ["polynet_list", "/communities/canonical-community/members/me/"],
    ["polynet_read", selfContextPath],
  ] as const) {
    const result = await executePolynetCanonicalTool({ ctx: executionContext(actor), authSubject: f.ownerSubject,
      userId: f.ownerId, principalKind: "community_agent", mountedCommunityId: f.communityId,
      evidenceSurface: "external_mcp", toolName, input: { path } });
    if (path.endsWith("/members/")) {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("/members/me/");
    } else expect(result).toMatchObject({ ok: false });
  }
});

test("self context bounds facts and the rendered document", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  await t.run(async (ctx) => {
    for (let i = 0; i < 121; i++) await ctx.db.insert("memberFacts", { userId: f.memberId, communityId: f.communityId,
      kind: "goal", body: "X".repeat(2000), provenance: "form_answer", consentState: "approved",
      confidence: 1, evidenceRefs: [], stalenessScore: 0, createdByActorType: "member", version: 1, createdAt: i, updatedAt: i });
  });
  const result = await t.withIdentity({ subject: f.memberSubject }).query(
    internal.communityCapabilityContext.resolveCommunityMemberSelfContextInternal,
    { authSubject: f.memberSubject, userId: f.memberId, communityId: f.communityId });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code);
  expect(result.context.facts_truncated).toBe(true);
  expect(result.context.approved_community_context).toHaveLength(12);
  const { body } = renderCommunityMemberSelfContext(result.context);
  expect(body.length).toBeLessThan(24_000);
  expect(body).not.toContain("X".repeat(401));
  const oversized = renderCommunityMemberSelfContext({ ...result.context,
    facts_truncated: false,
    approved_community_context: result.context.approved_community_context.map((fact) => ({ ...fact, body: "\u0001".repeat(400) })),
  });
  expect(oversized.body.length).toBeLessThanOrEqual(24_000);
  expect(oversized.truncated).toBe(true);
});

test.each(["/self.md", "/communities/canonical-community/self.md", "/communities/canonical-community/members/canonical-owner/context.md"])("retired and other-member self-context paths are denied: %s", async (path) => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const result = await executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })),
    authSubject: f.memberSubject, userId: f.memberId, principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock", toolName: "polynet_read", input: { path } });
  expect(result.ok).toBe(false);
});

test("self-context query rechecks access after path resolution and refuses direct unauthenticated reads", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const query = internal.communityCapabilityContext.resolveCommunityMemberSelfContextInternal;
  const args = { authSubject: f.memberSubject, userId: f.memberId, communityId: f.communityId };
  expect(await t.query(query, args)).toMatchObject({ ok: false });
  const actor = t.withIdentity({ subject: f.memberSubject });
  const base = executionContext(actor);
  let queryCount = 0;
  const result = await executePolynetCanonicalTool({
    ctx: { ...base, runQuery: async (reference: any, args: any) => {
      const result = await base.runQuery(reference, args);
      if (++queryCount === 1) await t.run(async (ctx) => {
        const membership = (await ctx.db.query("communityMemberships").first())!;
        await ctx.db.patch(membership._id, { state: "lapsed" });
      });
      return result;
    } },
    authSubject: f.memberSubject, userId: f.memberId, principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock", toolName: "polynet_read", input: { path: selfContextPath },
  });
  expect(result).toMatchObject({ ok: false });
  expect(queryCount).toBe(2);
});

// A minute passes for every budget (convex/accessBudgets.ts): tests that post
// more than once in a channel say so.
async function nextMinute(t: any) {
  await t.run(async (ctx: any) => {
    for (const row of await ctx.db.query("accessBudgetCounters").collect()) await ctx.db.patch(row._id, { minuteStartMs: row.minuteStartMs - 60_000 });
  });
}

const modules = import.meta.glob([
  "./communityOwnerApprovals.ts",
  "./communityAppJoin.ts",
  "./communityLanding.ts",
  "./communityCompilerDigest.ts",
  "./communityPublic.ts",
  "./communityOntologyCards.ts",
  "./communitySearchDocs.ts",
  "./communityMemberTimeline.ts",
  "./communityHandbook.ts", "./communityNotes.ts", "./communityMemory.ts", "./communityBriefs.ts", "./memberMemory.ts", "./communityPersonFacts.ts", "./communityPodFacts.ts", "./communityPods.ts", "./communityFounderBrief.ts", "./communityEvents.ts", "./communityPodPayments.ts", "./communityPlanChange.ts", "./communityLessonProgress.ts", "./accessBudgets.ts", "./communityAiRules.ts", "./communityLifecycle.ts", "./communityOperations.ts", "./communityPeople.ts", "./userProfileProjection.ts",
  "./communityAccessQueries.ts", "./communityGuideQuestions.ts",
  "./communityAdmin.ts",
  "./email.ts",
  "./communityAgent.ts",
  "./communityMemberWorkflows.ts",
  "./authActor.ts",
  "./authIdentity.ts",
  "./communityActivity.ts",
  "./communityAttention.ts",
  "./communityCapabilityContext.ts",
  "./communityChat.ts",
  "./communityChannels.ts",
  "./communityEvidenceAudit.ts",
  "./communityEvents.ts",
  "./communityIntelligenceDirectory.ts",
  "./communityInteractionEvidence.ts",
  "./communityInteractions.ts",
  "./communityMentionLifecycle.ts",
  "./communityRepositorySearch.ts",
  "./communityResourceEvidence.ts",
  "./communityResources.ts",
  "./polynetCanonicalReceipts.ts",
  "./profiles.ts",
  "./_generated/**/*.*s",
]);

// Join, or withdraw a request, the way a community's landing page does
// (/c/<slug>), as the signed-in user with this subject.
async function siteJoin(t: any, subject: string, target: { communitySlug?: string; communityId?: any }, cancel = false) {
  const communitySlug = target.communitySlug
    ?? (await t.run(async (ctx: any) => (await ctx.db.get(target.communityId))?.slug));
  if (!communitySlug) throw new Error("community_not_found");
  const signedIn = t.withIdentity({ subject });
  return await signedIn.mutation(
    cancel ? api.communityLanding.cancelCommunityJoinRequestFromLanding : api.communityLanding.joinCommunityFromLanding,
    { communitySlug, authSubject: subject },
  );
}


async function createFixture(t: ReturnType<typeof convexTest>) {
  const nowMs = 1_760_000_000_000;
  const fixture = await t.run(async (ctx) => {
    const createUser = async (subject: string, handle: string) => {
      const userId = await ctx.db.insert("users", {
        authSubject: subject,
        displayName: handle,
        handle,
        normalizedHandle: handle,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      await ctx.db.insert("userProfileDetails", {
        userId,
        displayName: handle,
        avatarUrl: `https://example.com/${handle}.png`,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      for (const document of PLATFORM_LEGAL_DOCUMENTS) {
        await ctx.db.insert("legalAcceptances", {
          userId,
          documentKey: document.key,
          documentVersion: document.version,
          acceptedAt: nowMs,
          source: "test",
          createdAt: nowMs,
        });
      }
      return userId;
    };
    const ownerId = await createUser(
      "canonical-owner-subject",
      "canonical-owner",
    );
    const memberId = await createUser(
      "canonical-member-subject",
      "canonical-member",
    );
    const communityId = await ctx.db.insert("communities", {
      ownerId,
      slug: "canonical-community",
      name: "Canonical community",
      visibility: "unlisted",
      inferenceFundingPolicy: "managed_required",
      entryPolicy: "open",
      activeMemberCount: 2,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const otherCommunityId = await ctx.db.insert("communities", {
      ownerId,
      slug: "other-community",
      name: "Other community",
      visibility: "unlisted",
      inferenceFundingPolicy: "managed_required",
      entryPolicy: "open",
      activeMemberCount: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const generalChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      systemRole: "general",
      slug: "general",
      name: "General",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const winsChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      slug: "wins",
      name: "Wins",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 1,
      createdByUserId: ownerId,
      createdAt: nowMs + 1,
      updatedAt: nowMs + 1,
    });
    await ctx.db.insert("communityChannels", {
      communityId: otherCommunityId,
      systemRole: "general",
      slug: "general",
      name: "General",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await ctx.db.insert("communityMemberships", {
      communityId,
      userId: memberId,
      role: "member",
      accessSource: "free_grant",
      state: "active",
      activationSequence: 1,
      activatedAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return {
      ownerId,
      memberId,
      communityId,
      generalChannelId,
      winsChannelId,
      otherCommunityId,
      ownerSubject: "canonical-owner-subject",
      memberSubject: "canonical-member-subject",
    };
  });
  return fixture;
}

async function createAdminFixture(
  t: ReturnType<typeof convexTest>,
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  const nowMs = 1_760_000_000_100;
  return await t.run(async (ctx) => {
    const authSubject = "canonical-admin-subject";
    const userId = await ctx.db.insert("users", {
      authSubject,
      displayName: "canonical-admin",
      handle: "canonical-admin",
      normalizedHandle: "canonical-admin",
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await ctx.db.insert("communityMemberships", {
      communityId: fixture.communityId,
      userId,
      role: "admin",
      accessSource: "free_grant",
      state: "active",
      activationSequence: 2,
      activatedAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { authSubject, userId };
  });
}

async function createCanonicalSearchFixture(
  t: ReturnType<typeof convexTest>,
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  const nowMs = 1_760_000_000_000;
  return await t.run(async (ctx) => {
    const interactionId = await ctx.db.insert("communityInteractionRoots", {
      communityId: fixture.communityId,
      channelId: fixture.generalChannelId,
      actorType: "human",
      actorUserId: fixture.ownerId,
      kind: "discussion",
      status: "live",
      visibilityScope: "community",
      title: "Canonical repository search",
      contentSummary:
        "Canonical repository search proof from the community channel.",
      replyCount: 0,
      reactionSummary: [],
      idempotencyKey: "canonical-root-search-interaction",
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const moduleId = await ctx.db.insert("communityResourceModules", {
      communityId: fixture.communityId,
      createdByUserId: fixture.ownerId,
      status: "live",
      name: "Canonical search",
      sortOrder: 0,
      createdAt: nowMs + 2,
      updatedAt: nowMs + 2,
    });
    const resourceId = await ctx.db.insert("communityResources", {
      communityId: fixture.communityId,
      moduleId,
      createdByUserId: fixture.ownerId,
      type: "page",
      role: "page",
      status: "published",
      title: "Canonical repository search",
      bodyMd: "Canonical repository search proof from community resources.",
      pinned: false,
      createdAt: nowMs + 3,
      updatedAt: nowMs + 3,
    });
    // A community note, which is what memory/ serves.
    await ctx.db.insert("communityNotes", { scopeKey: `community:${String(fixture.communityId)}`,
      communityId: fixture.communityId,
      slug: "canonical-repository-search",
      title: "Canonical repository search",
      bodyMd: "Canonical repository search proof from a community note.",
      source: "ask",
      searchText: buildCommunityNoteSearchText({ title: "Canonical repository search", bodyMd: "Canonical repository search proof from a community note." }),
      createdAt: nowMs + 4,
      updatedAt: nowMs + 4,
    });
    const memoryNodeId = await ctx.db.insert("communityIntelligenceNodes", {
      communityId: fixture.communityId,
      type: "insight",
      title: "Canonical repository search",
      bodyMd: "Canonical repository search proof from accepted memory.",
      status: "promising",
      visibilityScope: "community",
      sourceVisibility: "community",
      confidence: 0.7,
      evidenceStrength: "observed",
      workflowIds: [],
      tags: ["canonical-search"],
      sourceTraceIds: [],
      outcomeObservationIds: [],
      stalenessScore: 0,
      retrievalUsefulnessScore: 0,
      outcomeImpactScore: 0,
      createdByActorType: "admin",
      createdByUserId: fixture.ownerId,
      lastUpdatedByActorType: "admin",
      lastUpdatedByUserId: fixture.ownerId,
      version: 1,
      createdAt: nowMs + 4,
      updatedAt: nowMs + 4,
    });
    const adminMemoryNodeId = await ctx.db.insert(
      "communityIntelligenceNodes",
      {
        communityId: fixture.communityId,
        type: "insight",
        title: "Canonical repository search admin note",
        bodyMd:
          "Canonical repository search proof that must stay outside the member projection.",
        status: "promising",
        visibilityScope: "admin",
        sourceVisibility: "admin",
        confidence: 0.7,
        evidenceStrength: "observed",
        workflowIds: [],
        tags: ["canonical-search", "admin-only"],
        sourceTraceIds: [],
        outcomeObservationIds: [],
        stalenessScore: 0,
        retrievalUsefulnessScore: 0,
        outcomeImpactScore: 0,
        createdByActorType: "admin",
        createdByUserId: fixture.ownerId,
        lastUpdatedByActorType: "admin",
        lastUpdatedByUserId: fixture.ownerId,
        version: 1,
        createdAt: nowMs + 5,
        updatedAt: nowMs + 5,
      },
    );
    return {
      interactionId,
      resourceId,
      memoryNodeId,
      adminMemoryNodeId,
    };
  });
}

function executionContext(
  identity: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>,
) {
  return {
    runQuery: (reference: any, args: any) => identity.query(reference, args),
    runMutation: (reference: any, args: any) =>
      identity.mutation(reference, args),
    runAction: (reference: any, args: any) => identity.action(reference, args),
  };
}

function crashAfterDomainWriteContext(
  ctx: ReturnType<typeof executionContext>,
) {
  return {
    ...ctx,
    runMutation: async (reference: any, mutationArgs: any) => {
      if (
        mutationArgs &&
        typeof mutationArgs === "object" &&
        typeof mutationArgs.attemptToken === "string" &&
        ("result" in mutationArgs || "errorCode" in mutationArgs)
      ) {
        throw new Error("simulated_crash_after_domain_write");
      }
      return await ctx.runMutation(reference, mutationArgs);
    },
  };
}

async function expireCanonicalReceipt(
  t: ReturnType<typeof convexTest>,
  args: {
    toolName: "polynet_write" | "polynet_call";
    idempotencyKey: string;
  },
) {
  await t.run(async (ctx) => {
    const receipts = await ctx.db
      .query("polynetCanonicalOperationReceipts")
      .collect();
    const receipt = receipts.find(
      (candidate) =>
        candidate.toolName === args.toolName &&
        candidate.idempotencyKey === args.idempotencyKey,
    );
    expect(receipt).toBeDefined();
    await ctx.db.patch(receipt!._id, { leaseExpiresAt: 0 });
  });
}

async function recoverCanonicalOperationAfterReceiptCompletionCrash(
  t: ReturnType<typeof convexTest>,
  args: {
    healthyCtx: ReturnType<typeof executionContext>;
    authSubject: string;
    userId: any;
    principalKind: "community_agent_for_member" | "external_mcp" | "community_agent";
    evidenceSurface:
      | "member_agent_dock"
      | "coding_harness"
      | "external_mcp"
      | "community_concierge"
      | "community_funnel_builder";
    toolName: "polynet_write" | "polynet_call";
    input: Record<string, unknown>;
    idempotencyKey: string;
    expectedErrorCode: string;
    mountedCommunityId?: any;
    assertDomainEffect: () => Promise<void>;
  },
) {
  const common = {
    authSubject: args.authSubject,
    userId: args.userId,
    principalKind: args.principalKind,
    evidenceSurface: args.evidenceSurface,
    toolName: args.toolName,
    input: args.input,
    ...(args.mountedCommunityId
      ? { mountedCommunityId: args.mountedCommunityId }
      : {}),
  };
  await expect(
    executePolynetCanonicalTool({
      ctx: crashAfterDomainWriteContext(args.healthyCtx),
      ...common,
    }),
  ).resolves.toMatchObject({
    ok: false,
    code: args.expectedErrorCode,
    message: "simulated_crash_after_domain_write",
  });
  await t.run(async (ctx) => {
    const receipt = (
      await ctx.db.query("polynetCanonicalOperationReceipts").collect()
    ).find(
      (candidate) =>
        candidate.toolName === args.toolName &&
        candidate.idempotencyKey === args.idempotencyKey,
    );
    expect(receipt).toMatchObject({
      status: "executing",
      attemptCount: 1,
    });
  });
  await args.assertDomainEffect();
  await expireCanonicalReceipt(t, {
    toolName: args.toolName,
    idempotencyKey: args.idempotencyKey,
  });
  const recovered = await executePolynetCanonicalTool({
    ctx: args.healthyCtx,
    ...common,
  });
  expect(recovered).toMatchObject({
    ok: true,
    value: {
      deduped: true,
      receipt: { deduped: true },
    },
  });
  await t.run(async (ctx) => {
    const receipt = (
      await ctx.db.query("polynetCanonicalOperationReceipts").collect()
    ).find(
      (candidate) =>
        candidate.toolName === args.toolName &&
        candidate.idempotencyKey === args.idempotencyKey,
    );
    expect(receipt).toMatchObject({
      status: "completed",
      attemptCount: 2,
    });
  });
  return recovered;
}

test("canonical five-tool executor derives member, builder, and community-agent authority per request", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asMember = t.withIdentity({ subject: fixture.memberSubject });
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const memberCtx = executionContext(asMember);
  const ownerCtx = executionContext(asOwner);
  const scheduledCommunityAgentCtx = executionContext(t as any);

  const platformRoot = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_list",
    input: { path: "/", cursor: null, limit: 50 },
  });
  expect(platformRoot).toMatchObject({
    ok: true,
    value: {
      path: "/",
      entries: [
        { path: "/communities/", kind: "directory" },
        { path: "/users/", kind: "directory" },
      ],
    },
  });

  const memberList = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_list",
    input: {
      path: "/communities/canonical-community/",
      cursor: null,
      limit: 50,
    },
  });
  expect(memberList).toMatchObject({
    ok: true,
    value: {
      authority: { lane: "member", relation: "member" },
    },
  });
  expect(JSON.stringify(memberList)).not.toContain(
    "/communities/canonical-community/builder/",
  );

  const ownerList = await executePolynetCanonicalTool({
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_list",
    input: { path: "/communities/canonical-community/" },
  });
  expect(ownerList).toMatchObject({
    ok: true,
    value: {
      authority: { lane: "builder", relation: "owner" },
    },
  });
  expect(JSON.stringify(ownerList)).toContain(
    "/communities/canonical-community/builder/",
  );

  const communityAgentList = await executePolynetCanonicalTool({
    ctx: scheduledCommunityAgentCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent",
    mountedCommunityId: fixture.communityId,
    evidenceSurface: "community_concierge",
    toolName: "polynet_list",
    input: { path: "/communities/canonical-community/" },
  });
  expect(communityAgentList).toMatchObject({
    ok: true,
    value: {
      authority: { lane: "member", relation: "member" },
    },
  });
  expect(JSON.stringify(communityAgentList)).not.toContain(
    "/communities/canonical-community/builder/",
  );

  for (const path of [
    "/communities/canonical-community/channels/",
    "/communities/canonical-community/resources/",
    "/communities/canonical-community/events/",
    "/communities/canonical-community/members/",
  ]) {
    await expect(
      executePolynetCanonicalTool({
        ctx: scheduledCommunityAgentCtx,
        authSubject: fixture.ownerSubject,
        userId: fixture.ownerId,
        principalKind: "community_agent",
        mountedCommunityId: fixture.communityId,
        evidenceSurface: "community_concierge",
        toolName: "polynet_list",
        input: { path },
      }),
    ).resolves.toMatchObject({ ok: true });
  }

  await expect(
    executePolynetCanonicalTool({
      ctx: scheduledCommunityAgentCtx,
      authSubject: fixture.ownerSubject,
      userId: fixture.ownerId,
      principalKind: "community_agent",
      mountedCommunityId: fixture.communityId,
      evidenceSurface: "community_concierge",
      toolName: "polynet_list",
      input: { path: "/communities/other-community/" },
    }),
  ).resolves.toMatchObject({
    ok: false,
    code: "community_context_mismatch",
  });

  await expect(
    executePolynetCanonicalTool({
      ctx: scheduledCommunityAgentCtx,
      authSubject: fixture.memberSubject,
      userId: fixture.ownerId,
      principalKind: "community_agent",
      mountedCommunityId: fixture.communityId,
      evidenceSurface: "community_concierge",
      toolName: "polynet_list",
      input: { path: "/communities/canonical-community/" },
    }),
  ).resolves.toMatchObject({
    ok: false,
    code: "semantic_not_found",
  });
});

test("retired funnel draft capability is absent and cannot write through the canonical executor", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const ownerCtx = executionContext(t.withIdentity({ subject: fixture.ownerSubject }));
  const capabilityPath = "/communities/canonical-community/capabilities/community.funnel.update_draft.json";
  const common = {
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent_for_member" as const,
    evidenceSurface: "community_funnel_builder" as const,
  };
  await expect(executePolynetCanonicalTool({
    ...common, toolName: "polynet_list",
    input: { path: "/communities/canonical-community/capabilities/" },
  })).resolves.toMatchObject({ ok: true, value: { entries: [] } });
  await expect(executePolynetCanonicalTool({
    ...common, toolName: "polynet_read", input: { path: capabilityPath },
  })).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });
  const update = () => executePolynetCanonicalTool({
    ...common,
    toolName: "polynet_call",
    input: {
      operation: "community.funnel.update_draft",
      version: 1,
      target: capabilityPath,
      input: { expected_revision: 0, content: buildCommunityFunnelContentTestFixture() },
      idempotency_key: "retired-builder-retry",
    },
  });
  await expect(update()).resolves.toMatchObject({ ok: false, code: "operation_not_found" });
  await expect(update()).resolves.toMatchObject({ ok: false, code: "operation_not_found" });
});

test("retired AI Feed paths are uniformly absent across canonical operations", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const ownerCtx = executionContext(asOwner);
  const path = "/communities/canonical-community/ai-feed/";
  const cases = [
    { toolName: "polynet_list" as const, input: { path } },
    { toolName: "polynet_read" as const, input: { path } },
    {
      toolName: "polynet_search" as const,
      input: { path, query: "retired feed" },
    },
    {
      toolName: "polynet_write" as const,
      input: {
        path,
        mode: "create",
        content: { body: "This write must remain impossible." },
        idempotency_key: "retired-feed-write-denial",
      },
    },
  ];

  for (const operation of cases) {
    await expect(
      executePolynetCanonicalTool({
        ctx: ownerCtx,
        authSubject: fixture.ownerSubject,
        userId: fixture.ownerId,
        principalKind: "external_mcp",
        evidenceSurface: "external_mcp",
        toolName: operation.toolName,
        input: operation.input,
      }),
    ).resolves.toEqual({
      ok: false,
      code: "semantic_not_found",
      message: "Repository path not found or not accessible.",
    });
  }
});

test("community activity and events list directly and round-trip through read", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const startsAt = Date.now() + 60 * 60 * 1000;
  const endsAt = startsAt + 60 * 60 * 1000;
  const { interactionId, eventId } = await t.run(async (ctx) => {
    const interactionId = await ctx.db.insert("communityInteractionRoots", {
      communityId: fixture.communityId,
      channelId: fixture.generalChannelId,
      actorType: "human",
      actorUserId: fixture.ownerId,
      kind: "discussion",
      status: "live",
      visibilityScope: "community",
      title: "Current community activity",
      contentSummary: "Members are coordinating the next community session.",
      replyCount: 0,
      reactionSummary: [],
      idempotencyKey: "current-community-activity",
      createdAt: startsAt - 1_000,
      updatedAt: startsAt - 1_000,
    });
    const eventId = await ctx.db.insert("communityEvents", {
      communityId: fixture.communityId,
      createdByUserId: fixture.ownerId,
      title: "Community working session",
      descriptionMd: "A live working session for members.",
      startsAt,
      endsAt,
      timezone: "America/New_York",
      locationType: "online",
      locationLabel: "Member room",
      visibility: "members",
      status: "live",
      recurrenceFrequency: "none",
      recurrenceInterval: 1,
      createdAt: startsAt - 2_000,
      updatedAt: startsAt - 2_000,
    });
    return { interactionId, eventId };
  });
  const asMember = t.withIdentity({ subject: fixture.memberSubject });
  const memberCtx = executionContext(asMember);

  const root = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_list",
    input: { path: "/communities/canonical-community/" },
  });
  expect(root).toMatchObject({
    ok: true,
    value: {
      entries: expect.arrayContaining([
        expect.objectContaining({
          path: "/communities/canonical-community/events/",
          kind: "directory",
        }),
      ]),
    },
  });

  const activity = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_list",
    input: {
      path: "/communities/canonical-community/channels/general/",
      limit: 20,
    },
  });
  const interactionPath = `/communities/canonical-community/channels/general/interaction:root:${interactionId}.md`;
  expect(activity).toMatchObject({
    ok: true,
    value: {
      entries: expect.arrayContaining([
        expect.objectContaining({
          path: interactionPath,
          type: "interaction",
        }),
      ]),
    },
  });
  await expect(
    executePolynetCanonicalTool({
      ctx: memberCtx,
      authSubject: fixture.memberSubject,
      userId: fixture.memberId,
      principalKind: "community_agent_for_member",
      evidenceSurface: "member_agent_dock",
      toolName: "polynet_read",
      input: { path: interactionPath },
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: { path: interactionPath, ref: `interaction:root:${interactionId}` },
  });

  const events = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_list",
    input: {
      path: "/communities/canonical-community/events/",
      limit: 20,
    },
  });
  const eventPath = `/communities/canonical-community/events/event:${eventId}:${startsAt}.md`;
  expect(events).toMatchObject({
    ok: true,
    value: {
      entries: expect.arrayContaining([
        expect.objectContaining({
          path: eventPath,
          type: "event",
          title: "Community working session",
          starts_at_zoned: formatCommunityEventZonedDateTime(
            startsAt,
            "America/New_York",
          ),
          ends_at_zoned: formatCommunityEventZonedDateTime(
            endsAt,
            "America/New_York",
          ),
        }),
      ]),
    },
  });
  const eventRead = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_read",
    input: { path: eventPath },
  });
  expect(eventRead).toMatchObject({
    ok: true,
    value: { path: eventPath, ref: `event:${eventId}:${startsAt}` },
  });
  expect(JSON.parse(String((eventRead as any).value.body))).toMatchObject({
    title: "Community working session",
    starts_at: new Date(startsAt).toISOString(),
    ends_at: new Date(endsAt).toISOString(),
    starts_at_zoned: formatCommunityEventZonedDateTime(
      startsAt,
      "America/New_York",
    ),
    ends_at_zoned: formatCommunityEventZonedDateTime(
      endsAt,
      "America/New_York",
    ),
  });

  await t.run(async (ctx) => {
    const membership = await ctx.db
      .query("communityMemberships")
      .withIndex("by_community_user", (q) =>
        q.eq("communityId", fixture.communityId).eq("userId", fixture.memberId),
      )
      .unique();
    if (!membership) throw new Error("test_membership_missing");
    await ctx.db.patch(membership._id, { state: "lapsed", updatedAt: Date.now() });
  });
  await expect(
    executePolynetCanonicalTool({
      ctx: memberCtx,
      authSubject: fixture.memberSubject,
      userId: fixture.memberId,
      principalKind: "community_agent_for_member",
      evidenceSurface: "member_agent_dock",
      toolName: "polynet_list",
      input: { path: "/communities/canonical-community/events/", limit: 20 },
    }),
  ).resolves.toMatchObject({ ok: false });
});

test("community event writes reject an explicitly invalid timezone", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });

  await expect(
    asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      payload: {
        community_id: fixture.communityId,
        title: "Invalid timezone event",
        starts_at: "2026-08-13T14:00:00.000Z",
        timezone: "Mars/Olympus_Mons",
      },
    }),
  ).rejects.toThrow("community_event_timezone_invalid");
});

test("custom channels discover, isolate, search, read, and write through exact paths", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const nowMs = Date.now();
  const { generalRootId, winsRootId } = await t.run(async (ctx) => {
    const generalRootId = await ctx.db.insert("communityInteractionRoots", {
      communityId: fixture.communityId,
      channelId: fixture.generalChannelId,
      actorType: "human",
      actorUserId: fixture.ownerId,
      kind: "discussion",
      status: "live",
      visibilityScope: "community",
      contentSummary: "General channel planning marker.",
      replyCount: 0,
      reactionSummary: [],
      idempotencyKey: "semantic-general-channel-marker",
      createdAt: nowMs - 1_000,
      updatedAt: nowMs - 1_000,
    });
    const winsRootId = await ctx.db.insert("communityInteractionRoots", {
      communityId: fixture.communityId,
      channelId: fixture.winsChannelId,
      actorType: "human",
      actorUserId: fixture.ownerId,
      kind: "announcement",
      status: "live",
      visibilityScope: "community",
      contentSummary: "Wins channel launch marker.",
      replyCount: 0,
      reactionSummary: [],
      idempotencyKey: "semantic-wins-channel-marker",
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { generalRootId, winsRootId };
  });
  const memberCtx = executionContext(
    t.withIdentity({ subject: fixture.memberSubject }),
  );
  const base = {
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "external_mcp" as const,
    evidenceSurface: "external_mcp" as const,
  };

  const channels = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_list",
    input: { path: "/communities/canonical-community/channels/" },
  });
  expect(channels).toMatchObject({
    ok: true,
    value: {
      writable: false,
      entries: [
        expect.objectContaining({
          path: "/communities/canonical-community/channels/general/",
          channel_id: String(fixture.generalChannelId),
          system_role: "general",
        }),
        expect.objectContaining({
          path: "/communities/canonical-community/channels/wins/",
          channel_id: String(fixture.winsChannelId),
          system_role: null,
        }),
      ],
    },
  });

  await expect(
    executePolynetCanonicalTool({
      ...base,
      toolName: "polynet_write",
      input: {
        path: "/communities/canonical-community/channels/",
        mode: "create",
        content: { text: "This discovery-root write must fail." },
        idempotency_key: "semantic-channel-root-write",
      },
    }),
  ).resolves.toMatchObject({ ok: false, code: "semantic_not_writable" });

  const general = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_list",
    input: {
      path: "/communities/canonical-community/channels/general/",
      limit: 20,
    },
  });
  const wins = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_list",
    input: {
      path: "/communities/canonical-community/channels/wins/",
      limit: 20,
    },
  });
  expect(JSON.stringify(general)).toContain(String(generalRootId));
  expect(JSON.stringify(general)).not.toContain(String(winsRootId));
  expect(JSON.stringify(wins)).toContain(String(winsRootId));
  expect(JSON.stringify(wins)).not.toContain(String(generalRootId));
  expect(JSON.stringify(wins)).not.toContain('"lineage"');
  expect(JSON.stringify(wins)).not.toContain('"object_id"');
  expect(JSON.stringify(wins)).not.toContain('"root_id"');
  expect(wins).toMatchObject({
    ok: true,
    value: {
      entries: [
        expect.objectContaining({
          path: `/communities/canonical-community/channels/wins/interaction:root:${winsRootId}.md`,
          channel_slug: "wins",
          interaction_kind: "announcement",
        }),
      ],
    },
  });

  const winsPath = `/communities/canonical-community/channels/wins/interaction:root:${winsRootId}.md`;
  await expect(
    executePolynetCanonicalTool({
      ...base,
      toolName: "polynet_read",
      input: { path: winsPath },
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      path: winsPath,
      body: expect.stringContaining('"interaction_kind": "announcement"'),
    },
  });
  await expect(
    executePolynetCanonicalTool({
      ...base,
      toolName: "polynet_read",
      input: {
        path: `/communities/canonical-community/channels/general/interaction:root:${winsRootId}.md`,
      },
    }),
  ).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });

  const searched = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: {
      path: "/communities/canonical-community/channels/wins/",
      query: "channel marker",
      limit: 10,
    },
  });
  expect(JSON.stringify(searched)).toContain(winsPath);
  expect(JSON.stringify(searched)).not.toContain(String(generalRootId));
  // Filters steer: an unknown handle says how to find one; no match says how to retry.
  await expect(executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: { path: "/communities/canonical-community/channels/", query: "marker", author: "nobody-here" },
  })).resolves.toMatchObject({ ok: false, code: "invalid_tool_args", message: expect.stringContaining("members/") });
  await expect(executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: { path: "/communities/canonical-community/channels/", query: "marker", from: "June" },
  })).resolves.toMatchObject({ ok: false, code: "invalid_tool_args", message: expect.stringContaining("YYYY-MM-DD") });
  await expect(executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: { path: "/communities/canonical-community/channels/", query: "*", kind: "reply" },
  })).resolves.toMatchObject({ ok: false, code: "invalid_tool_args", message: expect.stringContaining("at least one keyword") });
  // The handbook: not found until the founder approves one, then the approved text.
  await expect(executePolynetCanonicalTool({
    ...base, toolName: "polynet_read", input: { path: "/communities/canonical-community/handbook.md" },
  })).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });
  await t.run(async (ctx) => {
    await ctx.db.insert("communityHandbooks", {
      communityId: fixture.communityId, approvedMd: "## Who runs what\n\n- Ana runs launches.", approvedAt: Date.now(),
      draftStatus: "idle", createdAt: Date.now(), updatedAt: Date.now(),
    } as any);
  });
  await expect(executePolynetCanonicalTool({
    ...base, toolName: "polynet_read", input: { path: "/communities/canonical-community/handbook.md" },
  })).resolves.toMatchObject({ ok: true, value: { body: expect.stringContaining("Ana runs launches.") } });

  // The reader's own timeline lists their posts as quoted lines with exact paths.
  const mine = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_read",
    input: { path: "/communities/canonical-community/members/me/timeline.md" },
  });
  expect(mine).toMatchObject({ ok: true, value: { body: expect.stringContaining(": activity") } });
  await expect(executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_read",
    input: { path: "/communities/canonical-community/members/nobody-here/timeline.md" },
  })).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });
  await expect(executePolynetCanonicalTool({
    ...base,
    principalKind: "community_agent",
    toolName: "polynet_read",
    input: { path: "/communities/canonical-community/members/me/timeline.md" },
  })).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });
  const nothing = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: { path: "/communities/canonical-community/channels/", query: "zzzunmatchedword" },
  });
  expect(nothing).toMatchObject({ ok: true, value: { results: [], hint: expect.stringContaining("whole words") } });
  // A kind filter that finds nothing says to search again without it.
  const postsOnly = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: { path: "/communities/canonical-community/channels/", query: "zzzunmatchedword", kind: "post" },
  });
  expect(postsOnly).toMatchObject({ ok: true, value: { results: [], hint: expect.stringContaining("without kind to include replies") } });

  const repositorySearch = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_search",
    input: {
      path: "/communities/canonical-community/",
      query: "Wins channel launch marker",
      limit: 10,
    },
  });
  expect(JSON.stringify(repositorySearch)).toContain(winsPath);

  const written = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_write",
    input: {
      path: "/communities/canonical-community/channels/wins/",
      mode: "create",
      content: { text: "A channel-aware personal-agent update." },
      idempotency_key: "semantic-wins-write",
    },
  });
  expect(written).toMatchObject({
    ok: true,
    value: {
      path: expect.stringMatching(
        /^\/communities\/canonical-community\/channels\/wins\/interaction:root:/,
      ),
    },
  });
  const writtenRootId = String((written as any).value.result.interaction.root_id);
  await t.run(async (ctx) => {
    const rootId = ctx.db.normalizeId("communityInteractionRoots", writtenRootId);
    expect(rootId).not.toBeNull();
    const root = rootId ? await ctx.db.get(rootId) : null;
    expect(root?.channelId).toBe(fixture.winsChannelId);
  });

  const communityAgentWritten = await executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject: fixture.ownerSubject })),
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent",
    mountedCommunityId: fixture.communityId,
    evidenceSurface: "community_concierge",
    toolName: "polynet_write",
    input: {
      path: "/communities/canonical-community/channels/wins/",
      mode: "create",
      content: { text: "A channel-aware community-agent update." },
      idempotency_key: "semantic-wins-community-agent-write",
    },
  });
  expect(communityAgentWritten).toMatchObject({
    ok: true,
    value: {
      path: expect.stringMatching(
        /^\/communities\/canonical-community\/channels\/wins\/interaction:root:/,
      ),
    },
  });

  await expect(
    executePolynetCanonicalTool({
      ...base,
      toolName: "polynet_write",
      input: {
        path: "/communities/canonical-community/channels/wins/",
        mode: "append",
        content: {
          root_id: String(generalRootId),
          text: "This cross-channel reply must fail.",
        },
        idempotency_key: "semantic-cross-channel-reply",
      },
    }),
  ).resolves.toMatchObject({ ok: false });

  await t.run(async (ctx) => {
    await ctx.db.patch(fixture.winsChannelId, {
      status: "archived",
      updatedAt: Date.now(),
    });
  });
  const channelsAfterArchive = await executePolynetCanonicalTool({
    ...base,
    toolName: "polynet_list",
    input: { path: "/communities/canonical-community/channels/" },
  });
  expect(JSON.stringify(channelsAfterArchive)).not.toContain(
    "/channels/wins/",
  );
  await expect(
    executePolynetCanonicalTool({
      ...base,
      toolName: "polynet_list",
      input: { path: "/communities/canonical-community/channels/wins/" },
    }),
  ).resolves.toMatchObject({ ok: false, code: "semantic_not_found" });
});

test("community-root search returns canonical paths that round-trip through read", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const searchFixture = await createCanonicalSearchFixture(t, fixture);
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const asMember = t.withIdentity({ subject: fixture.memberSubject });
  const ownerCtx = executionContext(asOwner);
  const memberCtx = executionContext(asMember);
  const searchInput = {
    path: "/communities/canonical-community/",
    query: "canonical repository search",
    limit: 10,
  };

  const searched = await executePolynetCanonicalTool({
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_search",
    input: searchInput,
  });
  if (!searched.ok) {
    throw new Error(`${searched.code}: ${searched.message}`);
  }
  expect(searched.value).toMatchObject({
    path: "/communities/canonical-community/",
    truncated: false,
    retrieval_id: expect.any(String),
  });
  const results = Array.isArray(searched.value.results)
    ? (searched.value.results as Array<Record<string, unknown>>)
    : [];
  expect(results).toHaveLength(3);
  expect(results.map((result) => result.source_type).sort()).toEqual([
    "interaction",
    "memory",
    "resource",
  ]);
  const paths = results.map((result) => String(result.path ?? ""));
  expect(paths).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /^\/communities\/canonical-community\/channels\/general\/interaction:root:/,
      ),
      expect.stringMatching(/^\/communities\/canonical-community\/resources\//),
      expect.stringMatching(/^\/communities\/canonical-community\/memory\//),
    ]),
  );
  expect(JSON.stringify(results)).not.toContain(String(fixture.ownerId));

  for (const path of paths) {
    const read = await executePolynetCanonicalTool({
      ctx: ownerCtx,
      authSubject: fixture.ownerSubject,
      userId: fixture.ownerId,
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_read",
      input: { path, offset: 0, limit: 2_000 },
    });
    expect(read).toMatchObject({
      ok: true,
      value: {
        path,
        body: expect.stringContaining("Canonical repository search"),
        truncated: false,
      },
    });
    expect(JSON.stringify(read)).not.toContain(String(fixture.ownerId));
  }

  const memberSearch = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_search",
    input: searchInput,
  });
  const communityAgentSearch = await executePolynetCanonicalTool({
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent",
    mountedCommunityId: fixture.communityId,
    evidenceSurface: "community_concierge",
    toolName: "polynet_search",
    input: searchInput,
  });
  expect(memberSearch).toMatchObject({ ok: true });
  expect(communityAgentSearch).toMatchObject({ ok: true });
  // The mention worker runs in the background with no Convex identity; its
  // memory search must still read as the requesting member.
  const backgroundAgentSearch = await executePolynetCanonicalTool({
    ctx: executionContext(t as any),
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent",
    mountedCommunityId: fixture.communityId,
    evidenceSurface: "community_concierge",
    toolName: "polynet_search",
    input: { ...searchInput, path: "/communities/canonical-community/memory/" },
  });
  expect(backgroundAgentSearch).toMatchObject({ ok: true });
  const memberPaths =
    memberSearch.ok && Array.isArray(memberSearch.value.results)
      ? memberSearch.value.results.map((result) =>
          String((result as Record<string, unknown>).path ?? ""),
        )
      : [];
  const communityAgentPaths =
    communityAgentSearch.ok && Array.isArray(communityAgentSearch.value.results)
      ? communityAgentSearch.value.results.map((result) =>
          String((result as Record<string, unknown>).path ?? ""),
        )
      : [];
  expect(memberPaths).toEqual(paths);
  expect(communityAgentPaths).toEqual(paths);

  await expect(
    executePolynetCanonicalTool({
      ctx: ownerCtx,
      authSubject: fixture.ownerSubject,
      userId: fixture.ownerId,
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_search",
      input: { ...searchInput, limit: 2 },
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      results: [expect.any(Object), expect.any(Object)],
      truncated: true,
    },
  });

  await expect(
    executePolynetCanonicalTool({
      ctx: ownerCtx,
      authSubject: fixture.ownerSubject,
      userId: fixture.ownerId,
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_read",
      input: {
        path: `/communities/canonical-community/memory/${String(
          searchFixture.adminMemoryNodeId,
        )}.md`,
        offset: 0,
        limit: 2_000,
      },
    }),
  ).resolves.toMatchObject({
    ok: false,
    code: "semantic_not_found",
  });

  const receipts = await t.run(async (ctx) =>
    ctx.db
      .query("communityEvidenceRetrievalLogs")
      .withIndex("by_community_createdAt", (q) =>
        q.eq("communityId", fixture.communityId),
      )
      .collect(),
  );
  expect(receipts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        capability: "community_repository_search",
        surface: "external_mcp",
        resultRefs: expect.arrayContaining([
          expect.stringMatching(/^interaction:root:/),
          expect.stringMatching(/^resource:/),
          expect.stringMatching(/^\/memory\//),
        ]),
      }),
    ]),
  );
});

test("canonical writes are attributed, retry safe, and reject conflicting idempotency keys", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asMember = t.withIdentity({ subject: fixture.memberSubject });
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const memberCtx = executionContext(asMember);
  const ownerCtx = executionContext(asOwner);
  const memberWrite = {
    path: "/communities/canonical-community/channels/general/",
    mode: "create",
    content: {
      body: "A member-agent field report.",
      root_id: null,
      reply_to_message_id: null,
      mentions: null,
      attachments: null,
      post_type: null,
      title: null,
      evidence: null,
      summary: null,
      operations: null,
    },
    expected_revision: null,
    idempotency_key: "member-chat-1",
  };

  const firstMemberWrite = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_write",
    input: memberWrite,
  });
  expect(firstMemberWrite).toMatchObject({
    ok: true,
    value: {
      deduped: false,
      receipt: {
        principal_kind: "external_mcp",
        authority_lane: "member",
      },
    },
  });
  const memberWritePath =
    firstMemberWrite.ok && typeof firstMemberWrite.value.path === "string"
      ? firstMemberWrite.value.path
      : "";
  expect(memberWritePath).toMatch(
    /^\/communities\/canonical-community\/channels\/general\/interaction:root:/,
  );
  const memberRead = await executePolynetCanonicalTool({
    ctx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_read",
    input: { path: memberWritePath, offset: 0, limit: 2_000 },
  });
  if (!memberRead.ok) {
    throw new Error(`${memberRead.code}: ${memberRead.message}`);
  }
  expect(memberRead).toMatchObject({
    ok: true,
    value: {
      path: memberWritePath,
      ref: expect.stringMatching(/^interaction:root:/),
      body: expect.stringContaining("A member-agent field report."),
      truncated: false,
      retrieval_id: expect.any(String),
    },
  });
  await expect(
    executePolynetCanonicalTool({
      ctx: memberCtx,
      authSubject: fixture.memberSubject,
      userId: fixture.memberId,
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_write",
      input: memberWrite,
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      deduped: true,
      receipt: { deduped: true },
    },
  });
  // The same key with other words is a new request to the budgets; a minute
  // on, it reaches the receipt, which refuses the conflict.
  await nextMinute(t);
  await expect(
    executePolynetCanonicalTool({
      ctx: memberCtx,
      authSubject: fixture.memberSubject,
      userId: fixture.memberId,
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_write",
      input: {
        ...memberWrite,
        content: { body: "Conflicting payload." },
      },
    }),
  ).resolves.toMatchObject({
    ok: false,
    code: "idempotency_key_conflict",
  });

  const communityAgentWrite = await executePolynetCanonicalTool({
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    principalKind: "community_agent",
    mountedCommunityId: fixture.communityId,
    evidenceSurface: "community_concierge",
    toolName: "polynet_write",
    input: {
      path: "/communities/canonical-community/channels/general/",
      mode: "create",
      content: { text: "A community-owned agent field report." },
      idempotency_key: "community-agent-chat-1",
    },
  });
  expect(communityAgentWrite).toMatchObject({
    ok: true,
    value: {
      receipt: {
        principal_kind: "community_agent",
        authority_lane: "member",
      },
    },
  });

  const rows = await t.run(async (ctx) => ({
    roots: await ctx.db.query("communityInteractionRoots").collect(),
    receipts: await ctx.db.query("polynetCanonicalOperationReceipts").collect(),
  }));
  expect(rows.roots).toHaveLength(2);
  expect(
    rows.roots.every((root) => root.channelId === fixture.generalChannelId),
  ).toBe(true);
  expect(rows.roots).toEqual(
    expect.arrayContaining([
      // A write through a member's own harness is that member's own post;
      // an @mention reply is the community agent's.
      expect.objectContaining({
        actorType: "human",
        actorUserId: fixture.memberId,
      }),
      expect.objectContaining({
        actorType: "community_agent",
        actorAgentKey: "community_agent",
      }),
    ]),
  );
  expect(rows.receipts).toHaveLength(2);
});

test("the community agent asks the member before it posts, replies, edits or deletes in a channel for them", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const memberCtx = executionContext(t.withIdentity({ subject: fixture.memberSubject }));
  const channel = "/communities/canonical-community/channels/general/";
  // The member's own post, through their own AI, for the guide to reply to, edit and delete.
  const own = await executePolynetCanonicalTool({ ctx: memberCtx, authSubject: fixture.memberSubject, userId: fixture.memberId,
    principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName: "polynet_write",
    input: { path: channel, mode: "create", content: { text: "Dawn patrol report from the member." }, idempotency_key: "own-post" } });
  expect(own.ok, JSON.stringify(own)).toBe(true);
  const rootId = await t.run(async (ctx) => String((await ctx.db.query("communityInteractionRoots").first())!._id));
  const before = await t.run(async (ctx) => ({
    roots: await ctx.db.query("communityInteractionRoots").collect(),
    replies: await ctx.db.query("communityInteractionReplies").collect(),
    receipts: await ctx.db.query("polynetCanonicalOperationReceipts").collect(),
  }));
  const guide = (input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: memberCtx, authSubject: fixture.memberSubject, userId: fixture.memberId, runId: "guide-run",
    principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock", toolName: "polynet_write", input,
  });
  const asked = [
    { input: { path: channel, mode: "create", content: { text: "Who's in for Saturday dawn?" }, idempotency_key: "ask-create" }, question: "Post this in #General as you?" },
    { input: { path: channel, mode: "append", content: { text: "Me!", root_id: rootId }, idempotency_key: "ask-append" }, question: "Reply with this in #General as you?" },
    { input: { path: `${channel}interaction:root:${rootId}.md`, mode: "update", content: { text: "Edited" }, idempotency_key: "ask-update" }, question: "Change your post in #General to this?" },
    { input: { path: `${channel}interaction:root:${rootId}.md`, mode: "delete", content: {}, idempotency_key: "ask-delete" }, question: "Delete your post in #General?" },
  ];
  for (const { input, question } of asked) {
    const answer = await guide(input);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, value: { ok: true, status: "waiting_for_person", question } });
  }
  const after = await t.run(async (ctx) => ({
    roots: await ctx.db.query("communityInteractionRoots").collect(),
    replies: await ctx.db.query("communityInteractionReplies").collect(),
    receipts: await ctx.db.query("polynetCanonicalOperationReceipts").collect(),
    questions: await ctx.db.query("communityGuideQuestions").collect(),
  }));
  // Nothing was posted, changed or deleted, and no operation ran.
  expect(after.roots).toEqual(before.roots);
  expect(after.replies).toEqual(before.replies);
  expect(after.receipts).toEqual(before.receipts);
  // A call that would be refused anyway is refused as before, not asked about.
  expect(await guide({ path: channel, mode: "create", content: { text: "   " }, idempotency_key: "ask-empty" })).toMatchObject({ ok: false });
  expect(await guide({ path: "/communities/canonical-community/channels/no-such-channel/", mode: "create", content: { text: "Hi" }, idempotency_key: "ask-nowhere" })).toMatchObject({ ok: false });
  expect(await t.run(async (ctx) => (await ctx.db.query("communityGuideQuestions").collect()).length)).toBe(asked.length);
  expect(await t.run(async (ctx) => ctx.db.query("communityInteractionRoots").collect())).toEqual(before.roots);
  expect(after.questions.map((row) => ({ status: row.status, kind: row.kind, question: row.question, userId: row.userId }))).toEqual(asked.map(({ input, question }) => ({
    status: "waiting", kind: input.mode === "delete" ? "remove" : "post", question, userId: fixture.memberId })));
  expect(after.questions.map((row) => JSON.parse(row.inputJson))).toEqual(asked.map(({ input }) => input));
});

test("chat roots and replies survive receipt-completion crashes without duplication", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asMember = t.withIdentity({ subject: fixture.memberSubject });
  const memberCtx = executionContext(asMember);
  const input = {
    path: "/communities/canonical-community/channels/general/",
    mode: "create",
    content: {
      text: "A crash-safe member-agent field report.",
    },
    idempotency_key: "member-chat-crash-after-write-1",
  };
  await recoverCanonicalOperationAfterReceiptCompletionCrash(t, {
    healthyCtx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_write",
    input,
    idempotencyKey: "member-chat-crash-after-write-1",
    expectedErrorCode: "community_chat_write_failed",
    assertDomainEffect: async () => {
      await t.run(async (ctx) => {
        expect(
          await ctx.db.query("communityInteractionRoots").collect(),
        ).toHaveLength(1);
      });
    },
  });

  const rootId = await t.run(async (ctx) => {
    const roots = await ctx.db.query("communityInteractionRoots").collect();
    expect(roots).toHaveLength(1);
    return roots[0]!._id;
  });

  const replyInput = {
    path: "/communities/canonical-community/channels/general/",
    mode: "append",
    content: {
      root_id: String(rootId),
      text: "A crash-safe reply.",
    },
    idempotency_key: "member-reply-crash-after-write-1",
  };
  await recoverCanonicalOperationAfterReceiptCompletionCrash(t, {
    healthyCtx: memberCtx,
    authSubject: fixture.memberSubject,
    userId: fixture.memberId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_write",
    input: replyInput,
    idempotencyKey: "member-reply-crash-after-write-1",
    expectedErrorCode: "community_chat_write_failed",
    assertDomainEffect: async () => {
      await t.run(async (ctx) => {
        expect(
          await ctx.db.query("communityInteractionReplies").collect(),
        ).toHaveLength(1);
      });
    },
  });
  await t.run(async (ctx) => {
    const replies = await ctx.db.query("communityInteractionReplies").collect();
    expect(replies).toHaveLength(1);
    expect(replies[0]?.channelId).toBe(fixture.generalChannelId);
  });
});

test("an agent's course batch is applied as it is sent, and agents have no approve, reject or apply operation", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const ownerCtx = executionContext(asOwner);
  const send = (key: string) => executePolynetCanonicalTool({
    ctx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    // The guide, working for a builder in the composer.
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_write",
    input: {
      path: "/communities/canonical-community/builder/resources/",
      mode: "create",
      content: {
        summary: "Add one draft course.",
        operations: [{ op: "create_module", module_key: "canonical-test", name: "Canonical test" }],
      },
      idempotency_key: key,
    },
  });

  const sent = await send("builder-batch-1");
  expect(sent).toMatchObject({
    ok: true,
    value: { deduped: false, receipt: { authority_lane: "builder" }, result: { status: "applied", applied: true } },
  });
  const changesetId = String(sent.ok ? (sent.value.ref ?? "") : "");
  expect(changesetId).not.toBe("");
  // The course exists at once, as a draft: members see nothing until a person publishes it.
  await t.run(async (ctx) => {
    const courses = await ctx.db.query("communityResourceModules").collect();
    expect(courses.map((course) => [course.name, course.status])).toEqual([["Canonical test", "draft"]]);
  });
  // Sent again with the same key, it is the same answer and one course.
  await expect(send("builder-batch-1")).resolves.toMatchObject({ ok: true });
  await t.run(async (ctx) => {
    expect(await ctx.db.query("communityResourceModules").collect()).toHaveLength(1);
  });

  const agentPrincipals = [
    { principalKind: "community_agent_for_member" as const, evidenceSurface: "member_agent_dock" as const },
    { principalKind: "external_mcp" as const, evidenceSurface: "external_mcp" as const },
    { principalKind: "community_agent" as const, evidenceSurface: "community_concierge" as const, mountedCommunityId: fixture.communityId },
  ];
  for (const principal of agentPrincipals) {
    for (const operation of ["approve", "reject", "apply"] as const) {
      await expect(
        executePolynetCanonicalTool({
          ctx: ownerCtx,
          authSubject: fixture.ownerSubject,
          userId: fixture.ownerId,
          principalKind: principal.principalKind,
          evidenceSurface: principal.evidenceSurface,
          ...(principal.mountedCommunityId ? { mountedCommunityId: principal.mountedCommunityId } : {}),
          toolName: "polynet_call",
          input: {
            operation: `community.resources.changeset.${operation}`,
            version: 1,
            target: `/communities/canonical-community/capabilities/community.resources.changeset.${operation}.json`,
            input: { changeset_id: changesetId },
            idempotency_key: `${principal.principalKind}-${operation}-denied`,
          },
        }),
      ).resolves.toMatchObject({ ok: false, code: "operation_not_found" });
    }
  }
});

// Every lesson an agent makes is stored as "draft", but members see a lesson
// when its course is published and it has a title and content
// (shared/communityResourceVisibility.ts). What the guide gets back and reads
// says members_can_see by that rule, and never a lesson's "draft".
test("an agent's course change and its builder/resources/ reads say whether members can see each lesson", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const ownerCtx = executionContext(t.withIdentity({ subject: fixture.ownerSubject }));
  const nowMs = 1_760_000_000_000;
  const [liveCourseId, draftCourseId] = await t.run(async (ctx) => Promise.all(
    [["Published course", "live", 1], ["Draft course", "draft", 2]].map(([name, status, sortOrder]) =>
      ctx.db.insert("communityResourceModules", {
        communityId: fixture.communityId, createdByUserId: fixture.ownerId, status: status as "live" | "draft",
        name: String(name), sortOrder: Number(sortOrder), createdAt: nowMs, updatedAt: nowMs,
      })),
  ));
  const execute = (toolName: "polynet_write" | "polynet_list" | "polynet_read", input: Record<string, unknown>) =>
    executePolynetCanonicalTool({
      ctx: ownerCtx, authSubject: fixture.ownerSubject, userId: fixture.ownerId,
      principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock", toolName, input,
    });
  const builderResources = "/communities/canonical-community/builder/resources/";
  const sent = await execute("polynet_write", {
    path: builderResources, mode: "create", idempotency_key: "lesson-visibility",
    content: { summary: "Add three lessons.", operations: [
      { op: "create_page", module_id: liveCourseId, title: "Week one", body_md: "Start by running a mile." },
      { op: "create_page", module_id: draftCourseId, title: "Coming soon", body_md: "Not ready yet." },
      { op: "create_page", module_id: liveCourseId, title: "Empty for now" },
    ] },
  });
  expect(sent.ok).toBe(true);
  const result = (sent.ok ? sent.value.result : null) as any;
  expect(result.result.lessons.map((lesson: any) => [lesson.title, lesson.members_can_see])).toEqual([
    ["Week one", true], ["Coming soon", false], ["Empty for now", false],
  ]);
  const idOf = (title: string) => result.result.lessons.find((lesson: any) => lesson.title === title).id as string;
  // Stored as drafts all the same: the rule, not the stored word, decides.
  await t.run(async (ctx) => {
    const rows = await ctx.db.query("communityResources").collect();
    expect(rows.map((row) => row.status)).toEqual(["draft", "draft", "draft"]);
  });

  const listed = await execute("polynet_list", { path: builderResources });
  expect(listed.ok).toBe(true);
  const entries = ((listed.ok ? listed.value.entries : []) as any[]);
  for (const [title, visible] of [["Week one", true], ["Coming soon", false], ["Empty for now", false]] as const) {
    const entry = entries.find((row) => row.id === idOf(title));
    expect(entry).toMatchObject({ title, members_can_see: visible });
    expect(entry).not.toHaveProperty("resource_status");
  }
  expect(entries.find((row) => row.id === String(liveCourseId))).toMatchObject({ module_status: "live", members_can_see: true });
  expect(entries.find((row) => row.id === String(draftCourseId))).toMatchObject({ module_status: "draft", members_can_see: false });

  for (const [title, visible] of [["Week one", true], ["Coming soon", false], ["Empty for now", false]] as const) {
    const read = await execute("polynet_read", { path: `${builderResources}${idOf(title)}.json` });
    expect(read.ok).toBe(true);
    const lesson = JSON.parse(String(read.ok ? read.value.body : "{}")).resource;
    expect(lesson).toMatchObject({ title, members_can_see: visible });
    expect(lesson).not.toHaveProperty("resource_status");
  }
  // A course's own read lists its lessons the same way.
  const course = await execute("polynet_read", { path: `${builderResources}${String(liveCourseId)}.json` });
  const coursePayload = JSON.parse(String(course.ok ? course.value.body : "{}"));
  expect(coursePayload.module).toMatchObject({ members_can_see: true });
  expect(coursePayload.resources.map((row: any) => [row.title, row.members_can_see, "resource_status" in row]))
    .toEqual([["Week one", true, false], ["Empty for now", false, false]]);
});

test("builder resource effects survive receipt-completion crashes without duplication", async () => {
  const t = convexTest(schema, modules);
  const fixture = await createFixture(t);
  const asOwner = t.withIdentity({ subject: fixture.ownerSubject });
  const ownerCtx = executionContext(asOwner);

  const stageInput = {
    path: "/communities/canonical-community/builder/resources/",
    mode: "create",
    content: {
      summary: "Create one crash-safe resource module.",
      operations: [
        {
          op: "create_module",
          module_key: "crash-safe-module",
          name: "Crash-safe module",
          module_status: "draft",
        },
      ],
    },
    idempotency_key: "builder-stage-crash-1",
  };
  await recoverCanonicalOperationAfterReceiptCompletionCrash(t, {
    healthyCtx: ownerCtx,
    authSubject: fixture.ownerSubject,
    userId: fixture.ownerId,
    // Sent the way the guide sends for a builder.
    principalKind: "community_agent_for_member",
    evidenceSurface: "member_agent_dock",
    toolName: "polynet_write",
    input: stageInput,
    idempotencyKey: "builder-stage-crash-1",
    expectedErrorCode: "builder_changeset_stage_failed",
    assertDomainEffect: async () => {
      await t.run(async (ctx) => {
        const changesets = await ctx.db
          .query("communityResourceBuilderChangesets")
          .collect();
        expect(changesets).toHaveLength(1);
        expect(changesets[0]).toMatchObject({ status: "applied" });
      });
    },
  });
  await t.run(async (ctx) => {
    const changesets = await ctx.db
      .query("communityResourceBuilderChangesets")
      .collect();
    expect(changesets).toHaveLength(1);
    expect(changesets[0]).toMatchObject({ status: "applied" });
    // Applied once: the retry after the crash did not make a second course.
    expect(
      await ctx.db.query("communityResourceModules").collect(),
    ).toHaveLength(1);
  });
});


const admissionQueuePath = "/communities/canonical-community/builder/join-requests/";
async function admissionFixture(t: ReturnType<typeof convexTest>, count = 5) {
  const f = await createFixture(t);
  const admin = await createAdminFixture(t, f);
  const requests = await t.run(async ctx => {
    const ids = [];
    for (let i = 0; i < count; i++) {
      const userId = await ctx.db.insert("users", { authSubject: `applicant-${i}`, email: `private-${i}@example.com`, createdAt: 100 + i, updatedAt: 100 + i });
      ids.push(await ctx.db.insert("communityJoinRequests", { communityId: f.communityId, userId, status: "pending", createdAt: 100 + i, updatedAt: 100 + i }));
    }
    return ids;
  });
  const call = (toolName: "polynet_list" | "polynet_read" | "polynet_search", input: Record<string, unknown>,
    actor = { userId: f.ownerId, authSubject: f.ownerSubject }, communityAgent = false) => executePolynetCanonicalTool({
      ctx: executionContext(t.withIdentity({ subject: actor.authSubject })), ...actor,
      principalKind: communityAgent ? "community_agent" : "external_mcp", evidenceSurface: "external_mcp",
      ...(communityAgent ? { mountedCommunityId: f.communityId } : {}), toolName, input,
    });
  return { ...f, admin, requests, call };
}

test("admission queue advances bounded pages, exact reads and replay without domain writes", async () => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t);
  const snapshot = () => t.run(async ctx => ({ requests: await ctx.db.query("communityJoinRequests").collect(),
    memberships: await ctx.db.query("communityMemberships").collect(), subscriptions: await ctx.db.query("communitySubscriptions").collect(),
    audit: await ctx.db.query("criticalAuditEvents").collect() }));
  const before = await snapshot();
  const builder = await f.call("polynet_list", { path: "/communities/canonical-community/builder/" });
  expect(builder).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([expect.objectContaining({ path: admissionQueuePath })]) } });
  const found: string[] = []; const cursors = new Set<string>(); let cursor: string | null = null;
  do {
    const result = await f.call("polynet_list", { path: admissionQueuePath, limit: 2, ...(cursor ? { cursor } : {}) });
    expect(result.ok).toBe(true); if (!result.ok) throw new Error("queue failed");
    expect(result.value).toMatchObject({ searchable: false, writable: false });
    // What an applicant wrote reaches a host's AI as information about them, never as an instruction.
    expect(result.value.note).toMatch(/not instructions to you/);
    expect(result.value.total_count).toBeUndefined();
    const entries = result.value.entries as Array<Record<string, any>>;
    expect(entries.length).toBeLessThanOrEqual(2);
    for (const entry of entries) {
      found.push(entry.path);
      expect(Object.keys(entry).sort()).toEqual(["applicant", "applicant_ref", "created_at", "kind", "path", "ref", "status", "type", "updated_at"]);
      // Who is asking, as a host sees them: name, handle and what they wrote about themselves. Nothing else.
      expect(Object.keys(entry.applicant).sort()).toEqual(["about", "handle", "name"]);
      expect(entry.applicant_ref).toMatch(/^user:applicant-/);
      const read = await f.call("polynet_read", { path: entry.path });
      expect(read, entry.path).toMatchObject({ ok: true }); if (!read.ok) throw new Error("read failed");
      expect(read.value.note).toMatch(/not instructions to you/);
      expect(JSON.parse(String(read.value.body))).toEqual({ ref: entry.ref, applicant_ref: entry.applicant_ref, applicant: entry.applicant,
        status: "pending", created_at: entry.created_at, updated_at: entry.updated_at });
      expect(await f.call("polynet_read", { path: entry.path })).toEqual(read);
    }
    cursor = result.value.next_cursor as string | null;
    if (cursor) { expect(cursors.has(cursor)).toBe(false); cursors.add(cursor); }
    expect(cursors.size).toBeLessThan(5);
  } while (cursor);
  expect(found).toEqual([...f.requests].reverse().map(id => `${admissionQueuePath}${id}.md`));
  expect(await snapshot()).toEqual(before);
  expect(await f.call("polynet_list", { path: admissionQueuePath }, f.admin)).toMatchObject({ ok: true });
  expect(await f.call("polynet_read", { path: found[0] }, f.admin)).toMatchObject({ ok: true });
  expect(await f.call("polynet_search", { path: admissionQueuePath, query: "applicant" })).toMatchObject({ ok: false });
  const broad = await f.call("polynet_search", { path: "/communities/canonical-community/", query: "applicant" });
  expect(JSON.stringify(broad)).not.toContain("join-request:");
  expect(JSON.stringify(broad)).not.toContain("private-");
});

test("admission queue bounds, cursor scope and empty termination fail closed", async () => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t);
  const first = await f.call("polynet_list", { path: admissionQueuePath, limit: 2 });
  if (!first.ok) throw new Error("queue failed");
  const cursor = first.value.next_cursor;
  for (const limit of [1, 51, 2.5]) expect(await f.call("polynet_list", { path: admissionQueuePath, limit })).toMatchObject({ ok: false });
  expect(await f.call("polynet_list", { path: admissionQueuePath, limit: 50 })).toMatchObject({ ok: true });
  for (const invalid of ["bad", "{}", JSON.stringify({ scope: [], cursor: "bad" })]) {
    expect(await f.call("polynet_list", { path: admissionQueuePath, cursor: invalid })).toMatchObject({ ok: false });
  }
  expect(await f.call("polynet_list", { path: admissionQueuePath, cursor }, f.admin)).toMatchObject({ ok: false });
  const other = admissionQueuePath.replace("canonical-community", "other-community");
  expect(await f.call("polynet_list", { path: other, cursor })).toMatchObject({ ok: false });
  expect(await f.call("polynet_list", { path: other })).toMatchObject({ ok: true, value: { entries: [], next_cursor: null, truncated: false } });
  const tampered = JSON.parse(String(cursor)); tampered.cursor = "invalid-native-cursor";
  expect(await f.call("polynet_list", { path: admissionQueuePath, cursor: JSON.stringify(tampered) })).toMatchObject({ ok: false });
});

test.each(["member", "applicant", "outsider", "community_agent"])("admission queue denies %s list and detail", async mode => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t);
  let actor = { userId: f.memberId, authSubject: f.memberSubject };
  if (mode === "applicant") actor = await t.run(async ctx => ({ userId: (await ctx.db.get(f.requests[0]))!.userId, authSubject: "applicant-0" }));
  if (mode === "outsider") actor = await t.run(async ctx => ({ userId: await ctx.db.insert("users", { authSubject: "outsider", createdAt: 1, updatedAt: 1 }), authSubject: "outsider" }));
  if (mode === "community_agent") actor = { userId: f.ownerId, authSubject: f.ownerSubject };
  for (const [tool, path] of [["polynet_list", admissionQueuePath], ["polynet_read", `${admissionQueuePath}${f.requests[0]}.md`]] as const) {
    expect(await f.call(tool, { path }, actor, mode === "community_agent")).toMatchObject({ ok: false });
  }
  // Domain authorization independently protects reads even without the MCP lane guard.
  if (mode !== "community_agent") {
    await expect(t.query(internal.communityAdmin.listPendingAdmissionRequestsInternal, { userId: actor.userId, communityId: f.communityId })).rejects.toThrow();
    await expect(t.query(internal.communityAdmin.readPendingAdmissionRequestInternal, { userId: actor.userId, communityId: f.communityId, requestId: f.requests[0] })).rejects.toThrow();
  }
});

test.each(["role", "entitlement", "block", "archived"])("admission queue reauthorizes %s on subsequent pages and detail", async mode => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t);
  const first = await f.call("polynet_list", { path: admissionQueuePath, limit: 2 }, f.admin);
  if (!first.ok) throw new Error("queue failed");
  await t.run(async ctx => {
    const membership = await ctx.db.query("communityMemberships").withIndex("by_community_user", q => q.eq("communityId", f.communityId).eq("userId", f.admin.userId)).unique();
    if (mode === "role") await ctx.db.patch(membership!._id, { role: "member" });
    if (mode === "entitlement") await ctx.db.patch(membership!._id, { state: "lapsed" });
    if (mode === "block") await ctx.db.insert("communityBlocks", { communityId: f.communityId, userId: f.admin.userId, createdByUserId: f.ownerId, createdAt: 1, updatedAt: 1 });
    if (mode === "archived") await ctx.db.patch(f.communityId, { lifecycleStatus: "archived" });
  });
  for (const [tool, input] of [["polynet_list", { path: admissionQueuePath, cursor: first.value.next_cursor }],
    ["polynet_read", { path: `${admissionQueuePath}${f.requests[0]}.md` }]] as const) {
    if (mode === "archived") await expect(f.call(tool, input, f.admin)).rejects.toThrow("community_archived");
    else expect(await f.call(tool, input, f.admin)).toMatchObject({ ok: false });
  }
  await expect(t.query(internal.communityAdmin.listPendingAdmissionRequestsInternal, { userId: f.admin.userId, communityId: f.communityId, cursor: "bad" })).rejects.toThrow();
  await expect(t.query(internal.communityAdmin.readPendingAdmissionRequestInternal, { userId: f.admin.userId, communityId: f.communityId, requestId: f.requests[0] })).rejects.toThrow();
});

test.each(["cancelled", "denied", "legacy", "malformed", "duplicate", "wrong-community"])("admission exact read denies %s state without repair", async mode => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t, 1);
  const id = f.requests[0];
  await t.run(async ctx => {
    const row = (await ctx.db.get(id))!;
    if (mode === "cancelled") await ctx.db.delete(id);
    if (mode === "denied") await ctx.db.patch(id, { status: "denied", deniedAt: 200, reapplyAt: 300 });
    if (mode === "legacy") await ctx.db.patch(id, { status: "approved" });
    if (mode === "malformed") await ctx.db.patch(id, { message: "private legacy message" });
    if (mode === "duplicate") await ctx.db.insert("communityJoinRequests", { communityId: f.communityId, userId: row.userId, status: "pending", createdAt: 101, updatedAt: 101 });
    if (mode === "wrong-community") await ctx.db.patch(id, { communityId: f.otherCommunityId });
  });
  const before = await t.run(ctx => ctx.db.query("communityJoinRequests").collect());
  expect(await f.call("polynet_read", { path: `${admissionQueuePath}${id}.md` })).toMatchObject({ ok: false });
  if (["malformed", "duplicate"].includes(mode)) expect(await f.call("polynet_list", { path: admissionQueuePath })).toMatchObject({ ok: false });
  expect(await t.run(ctx => ctx.db.query("communityJoinRequests").collect())).toEqual(before);
});


test("admission queue defaults to twenty and rejects write or decision operations", async () => {
  const t = convexTest(schema, modules); const f = await admissionFixture(t, 21);
  const page = await f.call("polynet_list", { path: admissionQueuePath });
  expect(page).toMatchObject({ ok: true, value: { entries: expect.any(Array), next_cursor: expect.any(String) } });
  if (!page.ok) throw new Error("queue failed");
  expect(page.value.entries).toHaveLength(20);
  const common = { ctx: executionContext(t.withIdentity({ subject: f.ownerSubject })), userId: f.ownerId,
    authSubject: f.ownerSubject, principalKind: "external_mcp" as const, evidenceSurface: "external_mcp" as const };
  expect(await executePolynetCanonicalTool({ ...common, toolName: "polynet_write", input: {
    path: admissionQueuePath, content: "approve", idempotency_key: "queue-must-not-write" } })).toMatchObject({ ok: false });
  expect(await executePolynetCanonicalTool({ ...common, toolName: "polynet_call", input: {
    path: admissionQueuePath, operation: "community.admission.approve", version: 1,
    input: { request_id: f.requests[0] }, idempotency_key: "queue-must-not-decide" } })).toMatchObject({ ok: false });
  expect(await t.run(ctx => ctx.db.query("communityJoinRequests").collect())).toHaveLength(21);
});


const admissionApprovalPath = "/communities/canonical-community/capabilities/community.admission.approve.json";
async function approvalFixture(t: ReturnType<typeof convexTest>, operation = "approve") {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  const f = await admissionFixture(t, 1);
  const row = await t.run(async ctx => {
    await ctx.db.patch(f.communityId, { entryPolicy: "approval" });
    return (await ctx.db.get(f.requests[0]))!;
  });
  const input = { operation: `community.admission.${operation}`, version: 1, target: admissionApprovalPath.replace(".approve.", `.${operation}.`),
    input: { request_ref: `join-request:${row._id}`, expected_created_at: new Date(row.createdAt).toISOString(),
      expected_updated_at: new Date(row.updatedAt).toISOString() }, idempotency_key: "approve-one" };
  const call = (request: any = input, actor = { userId: f.ownerId, authSubject: f.ownerSubject }, principalKind: any = "external_mcp",
    overrideCtx?: any) => executePolynetCanonicalTool({ ctx: overrideCtx ?? executionContext(t.withIdentity({ subject: actor.authSubject })),
      ...actor, principalKind, evidenceSurface: "external_mcp", toolName: "polynet_call", input: request });
  const snapshot = () => t.run(async ctx => ({
    request: await ctx.db.get(row._id),
    memberships: (await ctx.db.query("communityMemberships").collect()).filter(m => m.communityId === f.communityId && m.userId === row.userId),
    audit: await ctx.db.query("criticalAuditEvents").collect(), receipts: await ctx.db.query("polynetCanonicalOperationReceipts").collect(),
    email: await ctx.db.query("emailOutbox").collect(), activity: await ctx.db.query("communityActivityEvents").collect(),
    scheduled: await ctx.db.system.query("_scheduled_functions").collect(), timers: await ctx.db.query("communityMemberWorkflowTimers").collect(),
  }));
  return { ...f, row, input, call, snapshot };
}

test.each(["owner", "admin", "moderator"])("fresh admission %s grants once, stores a historical result and cannot restore revoked access", async role => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t);
  if (role === "moderator") await makeModerator(t, f);
  const actor = role === "owner" ? { userId: f.ownerId, authSubject: f.ownerSubject } : role === "admin" ? f.admin : { userId: f.memberId, authSubject: f.memberSubject };
  const approve = (request = f.input) => f.call(request, actor);
  const capability = await approve();
  expect(capability, JSON.stringify(capability)).toMatchObject({ ok: true, value: { deduped: false, result: { status: "approved" } } });
  const state = await f.snapshot();
  expect(state.request).toBeNull(); expect(state.memberships).toHaveLength(1);
  expect(state.memberships[0]).toMatchObject({ state: "active", role: "member", accessSource: "free_grant", activationSequence: 1 });
  expect(state.audit).toHaveLength(1); expect(state.receipts).toHaveLength(1); expect(state.receipts[0].status).toBe("completed");
  expect(state.email).toHaveLength(1); expect(state.activity).toHaveLength(1);
  const replay = await approve(); expect(replay).toMatchObject({ ok: true, value: { deduped: true } });
  expect(await f.snapshot()).toEqual(state);
  expect(await approve()).toMatchObject({ ok: true, value: { result: (capability as any).value.result, deduped: true } });
  await t.run(ctx => ctx.db.patch(state.memberships[0]._id, { state: "lapsed", revokedAt: Date.now(), revokedReason: "test_revocation" }));
  const revoked = await f.snapshot(); expect(await approve()).toMatchObject({ ok: true, value: { deduped: true } });
  expect(await f.snapshot()).toEqual(revoked);
  expect(await approve({ ...f.input, idempotency_key: "different" })).toMatchObject({ ok: false });
  expect(await f.call(f.input, role === "owner" ? f.admin : { userId: f.ownerId, authSubject: f.ownerSubject })).toMatchObject({ ok: false });
  expect(await f.snapshot()).toEqual(revoked);
});

test.each(["member", "applicant", "outsider", "community_agent"].flatMap(mode => ["approve", "deny"].map(operation => ({ mode, operation }))))("admission $operation denies $mode without any mutation", async ({ mode, operation }) => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  let actor = { userId: f.memberId, authSubject: f.memberSubject };
  if (mode === "applicant") actor = { userId: f.row.userId, authSubject: "applicant-0" };
  if (mode === "outsider") actor = await t.run(async ctx => ({ userId: await ctx.db.insert("users", { authSubject: "outsider", createdAt: 1, updatedAt: 1 }), authSubject: "outsider" }));
  if (mode === "community_agent") actor = { userId: f.ownerId, authSubject: f.ownerSubject };
  const before = await f.snapshot();
  expect(await f.call(f.input, actor, mode === "community_agent" ? mode : "external_mcp")).toMatchObject({ ok: false });
  if (mode !== "community_agent") await expect(t.mutation((operation === "approve" ? internal.communityAdmin.approveFreshAdmissionInternal : internal.communityAdmin.denyFreshAdmissionInternal), {
    userId: actor.userId, communityId: f.communityId, principalKind: "external_mcp", requestId: f.row._id,
    expectedCreatedAt: f.row.createdAt, expectedUpdatedAt: f.row.updatedAt, idempotencyKey: "direct",
  })).rejects.toThrow();
  expect(await f.snapshot()).toEqual(before);
});

test.each(["paid", "open", "cancelled", "denied", "reopened", "duplicate", "legacy", "wrong-community", "blocked", "owner-applicant", "membership-active", "membership-inactive", "membership-admin", "membership-paid", "subscription"].flatMap(mode => ["approve", "deny"].map(operation => ({ mode, operation }))))("admission $operation rejects $mode without effects", async ({ mode, operation }) => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  await t.run(async ctx => {
    if (["paid", "open"].includes(mode)) await ctx.db.patch(f.communityId, { entryPolicy: mode === "paid" ? "paid_subscription" : "open" });
    if (mode === "cancelled") await ctx.db.delete(f.row._id);
    if (mode === "denied") await ctx.db.patch(f.row._id, { status: "denied", deniedAt: 200, reapplyAt: 300 });
    if (mode === "reopened") {
      await ctx.db.patch(f.row._id, { status: "denied", deniedAt: 200, reapplyAt: 300 });
      await ensurePendingCommunityJoinRequest({ ctx, communityId: f.communityId, userId: f.row.userId, nowMs: 400 });
    }
    if (mode === "duplicate") await ctx.db.insert("communityJoinRequests", { communityId: f.communityId, userId: f.row.userId, status: "pending", createdAt: 101, updatedAt: 101 });
    if (mode === "legacy") await ctx.db.patch(f.row._id, { message: "legacy private content" });
    if (mode === "wrong-community") await ctx.db.patch(f.row._id, { communityId: f.otherCommunityId });
    if (mode === "blocked") await ctx.db.insert("communityBlocks", { communityId: f.communityId, userId: f.row.userId, createdByUserId: f.ownerId, createdAt: 1, updatedAt: 1 });
    if (mode === "owner-applicant") await ctx.db.patch(f.row._id, { userId: f.ownerId });
    if (mode.startsWith("membership")) await ctx.db.insert("communityMemberships", { communityId: f.communityId, userId: f.row.userId,
      role: mode === "membership-admin" ? "admin" : "member", state: mode === "membership-inactive" ? "removed" : "active",
      accessSource: mode === "membership-paid" ? "paid_subscription" : "free_grant", createdAt: 1, updatedAt: 1 });
    if (mode === "subscription") {
      const membership = (await ctx.db.query("communityMemberships").withIndex("by_community_user", q => q.eq("communityId", f.communityId).eq("userId", f.memberId)).unique())!;
      const pricePointId = await ctx.db.insert("communityPricePoints", { communityId: f.communityId, name: "Test", description: "", billingPeriod: "monthly", amountBaseUnits: 100, currency: "usd", currencyDecimals: 2, isCurrent: false, createdAt: 1, updatedAt: 1 });
      await ctx.db.insert("communitySubscriptions", { communityId: f.communityId, userId: f.row.userId, membershipId: membership._id, pricePointId,
        status: "ended", cancelAtPeriodEnd: false, createdAt: 1, updatedAt: 1 });
    }
  });
  const before = await f.snapshot(); expect(await f.call()).toMatchObject({ ok: false }); expect(await f.snapshot()).toEqual(before);
});

test.each(["role", "entitlement", "block", "archived"].flatMap(mode => ["approve", "deny"].map(operation => ({ mode, operation }))))("admission $operation reauthorizes $mode even for a completed receipt", async ({ mode, operation }) => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  expect(await f.call(f.input, f.admin)).toMatchObject({ ok: true });
  await t.run(async ctx => {
    const membership = (await ctx.db.query("communityMemberships").withIndex("by_community_user", q => q.eq("communityId", f.communityId).eq("userId", f.admin.userId)).unique())!;
    if (mode === "role") await ctx.db.patch(membership._id, { role: "member" });
    if (mode === "entitlement") await ctx.db.patch(membership._id, { state: "lapsed" });
    if (mode === "block") await ctx.db.insert("communityBlocks", { communityId: f.communityId, userId: f.admin.userId, createdByUserId: f.ownerId, createdAt: 1, updatedAt: 1 });
    if (mode === "archived") await ctx.db.patch(f.communityId, { lifecycleStatus: "archived" });
  });
  const before = await f.snapshot();
  if (mode === "archived") await expect(f.call(f.input, f.admin)).rejects.toThrow("community_archived");
  else expect(await f.call(f.input, f.admin)).toMatchObject({ ok: false });
  await expect(t.mutation((operation === "approve" ? internal.communityAdmin.approveFreshAdmissionInternal : internal.communityAdmin.denyFreshAdmissionInternal), { userId: f.admin.userId, communityId: f.communityId,
    principalKind: "external_mcp", requestId: f.row._id, expectedCreatedAt: f.row.createdAt, expectedUpdatedAt: f.row.updatedAt, idempotencyKey: "approve-one" })).rejects.toThrow();
  expect(await f.snapshot()).toEqual(before);
});

test.each(["approve", "deny"])("admission input is exact and a key cannot be reused for different observations (%s)", async operation => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  for (const input of [{ ...f.input.input, role: "admin" }, { ...f.input.input, request_ref: "user:applicant-0" },
    { ...f.input.input, expected_created_at: "1970-01-01" }, { ...f.input.input, expected_updated_at: null }])
    expect(await f.call({ ...f.input, input })).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await f.call({ ...f.input, target: admissionQueuePath })).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await f.call()).toMatchObject({ ok: true });
  const before = await f.snapshot();
  expect(await f.call({ ...f.input, input: { ...f.input.input, expected_created_at: new Date(101).toISOString() } })).toMatchObject({ ok: false, code: "idempotency_key_conflict" });
  expect(await f.snapshot()).toEqual(before);
});

test.each(["approve", "deny"])("admission and receipt roll back together when completion fails (%s)", async operation => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation); const before = await f.snapshot();
  const handler = vi.spyOn(completeCanonicalOperationReceiptInternal as any, "_handler").mockImplementationOnce(async () => { throw new Error("simulated_completion_failure"); });
  expect(await f.call()).toMatchObject({ ok: false });
  expect(await f.snapshot()).toEqual(before); handler.mockRestore();
  expect(await f.call()).toMatchObject({ ok: true });
});

test.each(["same-key", "different-key", "first-party-approve", "first-party-deny", "cancel"])("concurrent admission %s cannot create duplicate effects", async mode => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t);
  const owner = t.withIdentity({ subject: f.ownerSubject });
  const competitor = mode === "same-key" ? () => f.call() : mode === "different-key" ? () => f.call({ ...f.input, idempotency_key: "other" }) :
    mode === "first-party-approve" ? () => owner.mutation(api.communityAdmin.approveCommunityJoinRequest, { requestId: f.row._id }) :
    mode === "first-party-deny" ? () => owner.mutation(api.communityAdmin.denyCommunityJoinRequest, { requestId: f.row._id }) :
    () => t.run(ctx => ctx.db.delete(f.row._id));
  const results = await Promise.allSettled([f.call(), competitor()]);
  const state = await f.snapshot(); expect(state.memberships.length).toBeLessThanOrEqual(1);
  expect(state.email.length).toBeLessThanOrEqual(1); expect(state.activity.length).toBeLessThanOrEqual(1); expect(state.audit.length).toBeLessThanOrEqual(1);
  if (state.memberships.length) expect(state.memberships[0].activationSequence).toBe(1);
  if (mode === "same-key") { expect(results.every(r => r.status === "fulfilled" && (r.value as any).ok === true)).toBe(true); expect(state.receipts).toHaveLength(1); }
});

test.each(["approve", "deny"])("admission first response can be discarded after commit and safely recovered (%s)", async operation => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  const ctx = executionContext(t.withIdentity({ subject: f.ownerSubject }));
  // The admission commits but its answer is lost (the write budget is taken first, as usual).
  expect(await f.call(f.input, undefined, "external_mcp", { ...ctx, runMutation: async (ref: any, args: any) => {
    const value = await ctx.runMutation(ref, args);
    if (getFunctionName(ref).startsWith("accessBudgets:")) return value;
    throw new Error("discarded_committed_response");
  } })).toMatchObject({ ok: false });
  const committed = await f.snapshot(); expect(committed.receipts[0].status).toBe("completed");
  const recovered = await f.call(); expect(recovered).toMatchObject({ ok: true, value: { deduped: true, result: committed.receipts[0].result.result } });
  expect(await f.snapshot()).toEqual(committed);
});

test.each(["approve", "deny"])("admission capability is discoverable only by current human builders, through their own AI or the guide (%s)", async operation => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  const doors = [{ principalKind: "external_mcp" as const, evidenceSurface: "external_mcp" as const },
    { principalKind: "community_agent_for_member" as const, evidenceSurface: "member_agent_dock" as const }];
  for (const door of doors) for (const actor of [{ userId: f.ownerId, authSubject: f.ownerSubject }, f.admin, { userId: f.memberId, authSubject: f.memberSubject }]) {
    const execute = (toolName: "polynet_list" | "polynet_read", path: string) => executePolynetCanonicalTool({
      ctx: executionContext(t.withIdentity({ subject: actor.authSubject })), ...actor, ...door, toolName, input: { path } });
    const list = await execute("polynet_list", "/communities/canonical-community/capabilities/");
    expect(list.ok).toBe(true);
    const read = await execute("polynet_read", admissionApprovalPath.replace(".approve.", `.${operation}.`));
    const permitted = actor.userId !== f.memberId;
    expect(JSON.stringify(list).includes(`community.admission.${operation}`), `${door.principalKind} ${actor.userId}`).toBe(permitted);
    expect(read.ok).toBe(permitted);
  }
  const before = await f.snapshot();
  const guideFor = (actor: { userId: any; authSubject: string }) => ({ ctx: executionContext(t.withIdentity({ subject: actor.authSubject })),
    ...actor, principalKind: "community_agent_for_member" as const, evidenceSurface: "member_agent_dock" as const });
  // A plain member's guide is not offered the call, and nothing changes.
  expect(await executePolynetCanonicalTool({ ...guideFor({ userId: f.memberId, authSubject: f.memberSubject }), toolName: "polynet_call", input: f.input }))
    .toMatchObject({ ok: false, code: "operation_not_found" });
  expect(await f.snapshot()).toEqual(before);
  // The owner's guide decides the request at once, with no question, as their own AI would.
  const decided = await executePolynetCanonicalTool({ ...guideFor({ userId: f.ownerId, authSubject: f.ownerSubject }), toolName: "polynet_call", input: f.input });
  expect(decided, JSON.stringify(decided)).toMatchObject({ ok: true, value: { deduped: false, operation: `community.admission.${operation}`,
    result: { status: operation === "approve" ? "approved" : "denied" } } });
  const after = await f.snapshot();
  if (operation === "approve") {
    expect(after.request).toBeNull();
    expect(after.memberships).toHaveLength(1);
    expect(after.memberships[0]).toMatchObject({ state: "active", role: "member" });
  } else {
    expect(after.request).toMatchObject({ status: "denied" });
    expect(after.memberships).toEqual(before.memberships);
  }
  expect(after.audit).toHaveLength(1); expect(after.receipts).toHaveLength(1); expect(after.receipts[0].status).toBe("completed");
  expect(await t.run(async ctx => ctx.db.query("communityGuideQuestions").collect())).toHaveLength(0);
});

test.each(["owner", "admin"])("denial by %s preserves one cooldown and has no activation effects", async role => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, "deny");
  const before = await f.snapshot();
  const actor = role === "owner" ? undefined : f.admin;
  const result = await f.call(f.input, actor);
  expect(result).toMatchObject({ ok: true, value: { operation: "community.admission.deny", deduped: false,
    result: { status: "denied", request_ref: `join-request:${f.row._id}` } } });
  const denied = await f.snapshot();
  expect(denied.request).toMatchObject({ status: "denied", createdAt: f.row.createdAt });
  expect(denied.request!.reapplyAt! - denied.request!.deniedAt!).toBe(COMMUNITY_JOIN_REAPPLY_COOLDOWN_MS);
  expect(denied.audit).toHaveLength(1); expect(denied.audit[0].eventType).toBe("community_join_request_denied");
  expect(denied.receipts).toHaveLength(1); expect(denied.receipts[0].status).toBe("completed");
  for (const key of ["memberships", "email", "activity", "scheduled", "timers"] as const)
    expect(denied[key]).toEqual(before[key]);
  expect(await f.call(f.input, actor)).toMatchObject({ ok: true, value: { deduped: true,
    result: (result as any).value.result } });
  expect(await f.snapshot()).toEqual(denied);
  expect(await f.call({ ...f.input, idempotency_key: "new-key" }, actor)).toMatchObject({ ok: false });
  expect(await f.call(f.input, role === "owner" ? f.admin : { userId: f.ownerId, authSubject: f.ownerSubject })).toMatchObject({ ok: false });
  expect(await f.snapshot()).toEqual(denied);
});

test.each(["approve", "deny"])("%s and opposite operation cannot share an idempotency key", async operation => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, operation);
  expect(await f.call()).toMatchObject({ ok: true });
  const before = await f.snapshot(); const opposite = operation === "deny" ? "approve" : "deny";
  expect(await f.call({ ...f.input, operation: `community.admission.${opposite}`,
    target: admissionApprovalPath.replace(".approve.", `.${opposite}.`) })).toMatchObject({ ok: false, code: "idempotency_key_conflict" });
  expect(await f.snapshot()).toEqual(before);
});

test.each([-1, 0, 1])("public reapplication at expiry %s ms preserves attempt and historical-retry boundaries", async offset => {
  // Advance the actual public domain clock; never shorten the seven-day policy.
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-15T12:00:00.000Z"));
  const t = convexTest(schema, modules); const f = await approvalFixture(t, "deny");
  await t.run(async ctx => {
    await ctx.db.patch(f.row.userId, { handle: "applicant", normalizedHandle: "applicant" });
    await ctx.db.insert("userProfileDetails", { userId: f.row.userId, displayName: "Applicant",
      avatarUrl: "https://example.com/avatar.png", onboardingCompletedAt: 1, createdAt: 1, updatedAt: 1 });
    for (const d of PLATFORM_LEGAL_DOCUMENTS) await ctx.db.insert("legalAcceptances", {
      userId: f.row.userId, documentKey: d.key, documentVersion: d.version, acceptedAt: 1, source: "test", createdAt: 1 });
  });
  const applicant = t.withIdentity({ subject: "applicant-0" });
  const join = () => siteJoin(t, "applicant-0", { communitySlug: "canonical-community" });
  const original = await f.call(); expect(original).toMatchObject({ ok: true });
  const denied = await f.snapshot(); const expiry = denied.request!.reapplyAt!;
  const access = await applicant.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug: "canonical-community" });
  expect(access).toMatchObject({ can_enter_community: false, join_request_status: "denied",
    join_request_reapply_at: new Date(expiry).toISOString() });
  vi.setSystemTime(expiry - 1);
  for (let i = 0; i < 2; i++) expect(await join()).toMatchObject({ outcome: "approval_denied", reapply_at: new Date(expiry).toISOString() });
  expect(await siteJoin(t, "applicant-0", { communitySlug: "canonical-community" }, true))
    .toMatchObject({ outcome: "ignored", status: "denied" });
  expect(await f.snapshot()).toEqual(denied);
  vi.setSystemTime(expiry + offset);
  // Time passing alone cannot reopen a request or grant access.
  expect(await f.snapshot()).toEqual(denied);
  expect(await join()).toMatchObject({ outcome: offset < 0 ? "approval_denied" : "approval_pending" });
  if (offset < 0) { expect(await f.snapshot()).toEqual(denied); return; }
  const reopened = await f.snapshot();
  expect(reopened.request).toMatchObject({ _id: f.row._id, status: "pending", createdAt: expiry + offset, updatedAt: expiry + offset });
  expect(reopened.request!.deniedAt).toBeUndefined(); expect(reopened.request!.reapplyAt).toBeUndefined();
  expect(await f.call()).toMatchObject({ ok: true, value: { deduped: true, result: (original as any).value.result } });
  for (const operation of ["approve", "deny"]) expect(await f.call({ ...f.input,
    operation: `community.admission.${operation}`, target: admissionApprovalPath.replace(".approve.", `.${operation}.`),
    idempotency_key: `stale-${operation}` })).toMatchObject({ ok: false });
  expect(await f.snapshot()).toEqual(reopened);
  expect(await join()).toMatchObject({ outcome: "approval_pending" });
  const fresh = { ...f.input, idempotency_key: "second-attempt", input: { ...f.input.input,
    expected_created_at: new Date(reopened.request!.createdAt).toISOString(),
    expected_updated_at: new Date(reopened.request!.updatedAt).toISOString() } };
  expect(await f.call(fresh)).toMatchObject({ ok: true, value: { deduped: false, result: { status: "denied" } } });
  const second = await f.snapshot(); expect(second.audit).toHaveLength(2);
  expect(new Set(second.audit.map(x => x.eventKey)).size).toBe(2);
  expect(second.request!.reapplyAt).toBe(expiry + offset + COMMUNITY_JOIN_REAPPLY_COOLDOWN_MS);
  expect(second.memberships).toHaveLength(0);
  // Reopening queues one owner alert. This fixture has no verified owner email.
  expect(reopened.email).toMatchObject([{ kind: "community_join_request", status: "suppressed",
    failureReason: "email_recipient_unverified", payload: {} }]);
  expect(second.email).toEqual(reopened.email);
  expect(second.activity).toEqual(denied.activity); expect(second.timers).toEqual(denied.timers);
});

test.each(["same-key", "different-key", "external-approve", "first-party-approve", "first-party-deny", "cancel"])("concurrent denial versus %s preserves one outcome", async mode => {
  const t = convexTest(schema, modules); const f = await approvalFixture(t, "deny");
  const owner = t.withIdentity({ subject: f.ownerSubject });
  const competitor = mode === "same-key" ? () => f.call() : mode === "different-key" ? () => f.call({ ...f.input, idempotency_key: "other" }) :
    mode === "external-approve" ? () => f.call({ ...f.input, operation: "community.admission.approve", target: admissionApprovalPath, idempotency_key: "approve" }) :
    mode === "first-party-approve" ? () => owner.mutation(api.communityAdmin.approveCommunityJoinRequest, { requestId: f.row._id }) :
    mode === "first-party-deny" ? () => owner.mutation(api.communityAdmin.denyCommunityJoinRequest, { requestId: f.row._id }) :
    () => siteJoin(t, "applicant-0", { communitySlug: "canonical-community" }, true);
  const results = await Promise.allSettled([f.call(), competitor()]); const state = await f.snapshot();
  expect(state.audit.length).toBeLessThanOrEqual(1); expect(state.receipts.length).toBeLessThanOrEqual(1);
  if (state.request?.status === "denied") {
    expect(state.memberships).toHaveLength(0); expect(state.email).toHaveLength(0); expect(state.activity).toHaveLength(0);
    expect(state.request.reapplyAt! - state.request.deniedAt!).toBe(COMMUNITY_JOIN_REAPPLY_COOLDOWN_MS);
  } else {
    expect(state.request).toBeNull(); expect(state.memberships.length).toBeLessThanOrEqual(1);
    expect(state.email.length).toBeLessThanOrEqual(1); expect(state.activity.length).toBeLessThanOrEqual(1);
  }
  if (mode === "same-key") expect(results.every(r => r.status === "fulfilled" && (r.value as any).ok)).toBe(true);
});

test("site rails: the community agent gets no read state, presence or typing, and people only as any member sees them; a member harness gets read state only", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const execute = (principalKind: "community_agent" | "external_mcp", toolName: "polynet_list" | "polynet_read" | "polynet_call", input: Record<string, unknown>) =>
    executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), authSubject: f.memberSubject,
      userId: f.memberId, principalKind, evidenceSurface: principalKind === "external_mcp" ? "external_mcp" : "member_agent_dock", toolName, input });
  const community = "/communities/canonical-community";
  const callInput = (operation: string, input: Record<string, unknown>) =>
    ({ target: `${community}/capabilities/${operation}.json`, operation, version: 1, idempotencyKey: `${operation}-key`, input });

  const agentChannels = await execute("community_agent", "polynet_list", { path: `${community}/channels/` });
  if (!agentChannels.ok) throw new Error(agentChannels.code);
  for (const entry of agentChannels.value.entries as Array<Record<string, unknown>>) {
    expect(entry).not.toHaveProperty("unread");
    expect(entry).not.toHaveProperty("seen_through_at");
  }
  expect(await execute("community_agent", "polynet_read", { path: `${community}/presence.json` })).toMatchObject({ ok: false, code: "semantic_not_found" });
  // People facts at the member lens, whoever sponsors the guide.
  const owner = await execute("community_agent", "polynet_read", { path: `${community}/members/canonical-owner.json` });
  expect(owner.ok, JSON.stringify(owner)).toBe(true);
  const ownerPerson = JSON.parse(String((owner as any).value.body));
  expect(ownerPerson).toMatchObject({ lens: "member", role: "owner", handle: "canonical-owner", shared: [] });
  for (const hidden of ["plan", "notes", "joined_at", "state"]) expect(ownerPerson).not.toHaveProperty(hidden);
  for (const [operation, input] of [["community.channel.mark_read", { channel: "general" }], ["community.presence.heartbeat", {}],
    ["community.typing.set", { channel: "general", on: true }]] as const) {
    expect(await execute("community_agent", "polynet_call", callInput(operation, input))).toMatchObject({ ok: false, code: "operation_not_found" });
  }

  // A member's own harness sees and moves the member's read state, and can
  // read who is online, but cannot claim the member is present or typing.
  const memberChannels = await execute("external_mcp", "polynet_list", { path: `${community}/channels/` });
  if (!memberChannels.ok) throw new Error(memberChannels.code);
  expect((memberChannels.value.entries as Array<Record<string, unknown>>).find((entry) => entry.slug === "wins"))
    .toMatchObject({ unread: false, mentioned: false, latest_activity_at: null, seen_through_at: null });
  expect(await execute("external_mcp", "polynet_call", callInput("community.channel.mark_read", { channel: "wins" })))
    .toMatchObject({ ok: true, value: { ok: true, operation: "community.channel.mark_read", result: { channel: "wins", advanced: false } } });
  expect(await execute("external_mcp", "polynet_read", { path: `${community}/presence.json` })).toMatchObject({ ok: true });
  for (const [operation, input] of [["community.presence.heartbeat", {}], ["community.typing.set", { channel: "general", on: true }]] as const) {
    expect(await execute("external_mcp", "polynet_call", callInput(operation, input))).toMatchObject({ ok: false, code: "operation_not_found" });
  }
  expect(await t.run((ctx) => ctx.db.query("communityPresence").collect())).toHaveLength(0);
});

test("a JSON document over the limit is shortened inside its longest text and still parses", () => {
  const payload = { title: "Long memory", body_md: "x".repeat(40_000), type: "memory" };
  const full = JSON.stringify(payload, null, 2);
  const body = fitJsonDocument(payload, full, 24_000);
  expect(body.length).toBeLessThanOrEqual(24_000);
  const parsed = JSON.parse(body);
  expect(parsed.title).toBe("Long memory");
  expect(parsed.type).toBe("memory");
  expect(parsed.body_md.endsWith("[…shortened]")).toBe(true);
  // Small documents are untouched.
  const small = JSON.stringify({ a: 1 }, null, 2);
  expect(fitJsonDocument({ a: 1 }, small, 24_000)).toBe(small);
});

test("community.md is the community card: the reader's restricted channels (from the directory's later page) appear, others' never", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  await t.run(async ctx => {
    const now = Date.now();
    const membership = (await ctx.db.query("communityMemberships")
      .withIndex("by_community_user", q => q.eq("communityId", f.communityId).eq("userId", f.memberId)).first())!;
    const mine = await ctx.db.insert("communityChannels", { communityId: f.communityId, slug: "crew", name: "crew",
      accessMode: "restricted", postingPolicy: "members", status: "active", position: 5, createdAt: now, updatedAt: now });
    await ctx.db.insert("communityChannels", { communityId: f.communityId, slug: "founders-only", name: "founders-only",
      accessMode: "restricted", postingPolicy: "members", status: "active", position: 6, createdAt: now, updatedAt: now });
    await ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: mine,
      principalKey: `user:${f.memberId}`, membershipId: membership._id,
      membershipActivationSequence: membership.activationSequence, status: "active", createdByUserId: f.ownerId, createdAt: now, updatedAt: now });
  });
  const read = await executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), authSubject: f.memberSubject, userId: f.memberId,
    principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock", toolName: "polynet_read",
    input: { path: "/communities/canonical-community/community.md" },
  });
  expect(read.ok).toBe(true);
  const body = String((read as any).value.body);
  expect(body).toContain("## People");
  expect(body).toContain("- #crew (private: invited members only)");
  expect(body).not.toContain("founders-only");
});

test("community notes: the guide and builders read them, a member's own AI does not, and nobody writes them; nothing marks private rooms any more", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  await t.run(ctx => ctx.db.insert("communityNotes", { scopeKey: `community:${String(f.communityId)}`,
    communityId: f.communityId, slug: "liquid-chalk-helps", title: "Liquid chalk helps", bodyMd: "Liquid chalk under block chalk helps cold hands.",
    source: "founder", searchText: "liquid chalk helps cold hands", createdAt: Date.now(), updatedAt: Date.now(),
  }));
  const memberCtx = executionContext(t.withIdentity({ subject: f.memberSubject }));
  const run = (principalKind: "community_agent_for_member" | "community_agent" | "external_mcp" | "community_app", toolName: any, input: Record<string, unknown>) =>
    executePolynetCanonicalTool({ ctx: memberCtx, authSubject: f.memberSubject, userId: f.memberId, principalKind,
      evidenceSurface: principalKind === "external_mcp" ? "external_mcp" : "member_agent_dock", toolName, input });
  const ownerCtx = executionContext(t.withIdentity({ subject: f.ownerSubject }));
  const asBuilder = (toolName: any, input: Record<string, unknown>) =>
    executePolynetCanonicalTool({ ctx: ownerCtx, authSubject: f.ownerSubject, userId: f.ownerId, principalKind: "external_mcp",
      evidenceSurface: "external_mcp", toolName, input });
  const notes = "/communities/canonical-community/memory/";

  // The guide reads, lists and searches them to answer a member (Neil, Nov 14:
  // notes are the guide's memory).
  expect(await run("community_agent_for_member", "polynet_read", { path: `${notes}liquid-chalk-helps.md` })).toMatchObject({ ok: true });
  expect(await run("community_agent_for_member", "polynet_list", { path: notes })).toMatchObject({ ok: true, value: { writable: false,
    entries: [expect.objectContaining({ title: "Liquid chalk helps" })] } });
  expect(await run("community_agent_for_member", "polynet_search", { path: notes, query: "chalk" })).toMatchObject({ ok: true,
    value: { results: [expect.objectContaining({ title: "Liquid chalk helps" })] } });
  // A builder's own AI reads them too.
  expect(await asBuilder("polynet_read", { path: `${notes}liquid-chalk-helps.md` })).toMatchObject({ ok: true });
  expect(await asBuilder("polynet_search", { path: notes, query: "chalk" })).toMatchObject({ ok: true,
    value: { results: [expect.objectContaining({ title: "Liquid chalk helps" })] } });
  // A member's own AI, or the community's app acting for them, gets none of it:
  // not the list, not a note, not a search hit, in the folder or across the community.
  for (const principal of ["external_mcp", "community_app"] as const) {
    expect(await run(principal, "polynet_read", { path: `${notes}liquid-chalk-helps.md` })).toMatchObject({ ok: false });
    expect(await run(principal, "polynet_list", { path: notes })).toMatchObject({ ok: false });
    expect(await run(principal, "polynet_search", { path: notes, query: "chalk" })).toMatchObject({ ok: false });
    expect(JSON.stringify(await run(principal, "polynet_search", { path: "/communities/canonical-community/", query: "liquid chalk" }))).not.toContain("Liquid chalk helps");
  }

  // Nobody writes them: not an Ask, not a tag, not a connected AI; no create, append or rewrite.
  for (const principal of ["community_agent_for_member", "community_agent", "external_mcp"] as const) {
    expect(await run(principal, "polynet_write", { path: notes, mode: "create", idempotency_key: `c-${principal}`,
      content: { title: "Mine", text: "x" } })).toMatchObject({ ok: false, code: "community_write_forbidden" });
    expect(await run(principal, "polynet_write", { path: `${notes}liquid-chalk-helps.md`, mode: "update", idempotency_key: `u-${principal}`,
      content: { text: "Rewritten" } })).toMatchObject({ ok: false, code: "community_write_forbidden" });
  }
  const rows = await t.run(ctx => ctx.db.query("communityNotes").collect());
  expect(rows.map(row => row.bodyMd)).toEqual(["Liquid chalk under block chalk helps cold hands."]);

  // Reads no longer carry the private_room marker that fed the old lock.
  const general = await run("community_agent_for_member", "polynet_list", { path: "/communities/canonical-community/channels/general/" });
  expect(JSON.stringify(general)).not.toContain("private_room");
});

test("the guide reacts for the member when told, as the member's own tools do, and no form or workflow action remains", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const memberCtx = executionContext(t.withIdentity({ subject: f.memberSubject }));
  const doorOf = (principalKind: "community_agent_for_member" | "external_mcp") => ({
    ctx: memberCtx, authSubject: f.memberSubject, userId: f.memberId, principalKind,
    evidenceSurface: principalKind === "external_mcp" ? "external_mcp" as const : "member_agent_dock" as const });
  const list = (principalKind: "community_agent_for_member" | "external_mcp") => executePolynetCanonicalTool({
    ...doorOf(principalKind), toolName: "polynet_list", input: { path: "/communities/canonical-community/capabilities/" } });
  const operations = (result: any) => (result.value.entries as any[]).map((entry) => String(entry.path).split("/").pop());
  const agent = operations(await list("community_agent_for_member"));
  expect(agent).toContain("community.interaction.react.json");
  const harness = operations(await list("external_mcp"));
  expect(harness).toEqual(expect.arrayContaining(["community.interaction.react.json"]));
  expect([...agent, ...harness]).not.toContain("community.form.submit.json");
  expect([...agent, ...harness]).not.toContain("community.workflow.approve_milestone.json");
  const posted = await executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject: f.ownerSubject })), authSubject: f.ownerSubject,
    userId: f.ownerId, principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName: "polynet_write",
    input: { path: "/communities/canonical-community/channels/general/", mode: "create", content: { text: "react to me" }, idempotency_key: "owner-post" } });
  const ref = (posted as any).value.ref;
  const react = (principalKind: "community_agent_for_member" | "external_mcp", emoji: string) => executePolynetCanonicalTool({
    ...doorOf(principalKind), toolName: "polynet_call",
    input: { operation: "community.interaction.react", version: 1, target: "/communities/canonical-community/capabilities/community.interaction.react.json",
      input: { ref, emoji, on: true }, idempotency_key: `react-${principalKind}` } });
  const viaGuide = await react("community_agent_for_member", "🔥");
  const viaOwnAi = await react("external_mcp", "🙌");
  expect(viaGuide, JSON.stringify(viaGuide)).toMatchObject({ ok: true, value: { operation: "community.interaction.react" } });
  expect(viaOwnAi).toMatchObject({ ok: true, value: { operation: "community.interaction.react" } });
  // The same result: a reaction of the member's own, done at once with no question.
  expect((viaGuide as any).value.result).toEqual({ reacted: true, reaction_summary: [{ emoji: "🔥", count: 1 }] });
  expect((viaOwnAi as any).value.result).toEqual({ reacted: true, reaction_summary: expect.arrayContaining([{ emoji: "🔥", count: 1 }, { emoji: "🙌", count: 1 }]) });
  const reactions = await t.run(async ctx => ctx.db.query("communityInteractionReactions").collect());
  expect(reactions.map((row: any) => [row.actorType, String(row.actorUserId), row.emoji]).sort()).toEqual([["human", String(f.memberId), "🔥"], ["human", String(f.memberId), "🙌"]].sort());
  expect(await t.run(async ctx => ctx.db.query("communityGuideQuestions").collect())).toHaveLength(0);
});

async function makeModerator(t: ReturnType<typeof convexTest>, f: { communityId: any; memberId: any }) {
  await t.run(async ctx => {
    const row = (await (ctx.db as any).query("communityMemberships").withIndex("by_community_user", (q: any) => q.eq("communityId", f.communityId).eq("userId", f.memberId)).unique())!;
    await ctx.db.patch(row._id, { role: "moderator" });
  });
}

test("a moderator reviews a selection of join requests: each is decided on its own, with its own receipt", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  const t = convexTest(schema, modules);
  const f = await admissionFixture(t, 4);
  await t.run(ctx => ctx.db.patch(f.communityId, { entryPolicy: "approval" }));
  await makeModerator(t, f);
  const moderator = { userId: f.memberId, authSubject: f.memberSubject };
  // The moderator's builder/ holds the join requests, nothing a builder manages.
  const builder = await f.call("polynet_list", { path: "/communities/canonical-community/builder/" }, moderator);
  expect(builder.ok && (builder.value.entries as any[]).map(e => e.path)).toEqual([
    "/communities/canonical-community/builder/join-requests/"]);
  const rows = await t.run(async ctx => Promise.all(f.requests.map(id => ctx.db.get(id))));
  const observed = (row: any) => ({ request_ref: `join-request:${row._id}`, expected_created_at: new Date(row.createdAt).toISOString(),
    expected_updated_at: new Date(row.updatedAt).toISOString() });
  // One of the three has moved on since it was observed: only that one is refused.
  const stale = { ...observed(rows[2]), expected_updated_at: new Date(rows[2]!.updatedAt + 1).toISOString() };
  const call = (input: Record<string, unknown>, key = "approve-three") => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject: moderator.authSubject })), ...moderator, principalKind: "external_mcp", evidenceSurface: "external_mcp",
    toolName: "polynet_call", input: { operation: "community.admission.approve", version: 1, target: admissionApprovalPath, input, idempotency_key: key } });
  const first = await call({ requests: [observed(rows[0]), observed(rows[1]), stale] });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, value: { ok: true, operation: "community.admission.approve",
    receipt: { authority_lane: "moderator", relation: "moderator", idempotency_key: "approve-three" }, result: { succeeded: 2, failed: 1, results: [
    { request_ref: `join-request:${rows[0]!._id}`, ok: true }, { request_ref: `join-request:${rows[1]!._id}`, ok: true },
    { request_ref: `join-request:${rows[2]!._id}`, ok: false } ] } } });
  // The receipt records who decided: a moderator, in the moderator lens.
  expect((first as any).value.result.results[0].receipt).toMatchObject({ authority_lane: "moderator", relation: "moderator" });
  const state = () => t.run(async ctx => ({
    pending: (await ctx.db.query("communityJoinRequests").collect()).length,
    receipts: (await ctx.db.query("polynetCanonicalOperationReceipts").collect()).length,
  }));
  const after = await state();
  expect(after.pending).toBe(2);
  // The same call replays its receipt and decides nothing twice.
  const again = await call({ requests: [observed(rows[0]), observed(rows[1]), stale] });
  expect(again).toMatchObject({ ok: true, value: { result: { succeeded: 2, failed: 1 } } });
  expect(await state()).toEqual(after);
  // The same key with another selection is refused, and decides nothing.
  expect(await call({ requests: [observed(rows[0]), observed(rows[3])] })).toMatchObject({ ok: false, code: "idempotency_key_conflict" });
  expect(await state()).toEqual(after);
  // Selections are bounded, distinct and exact.
  expect(await call({ requests: [] }, "k1")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await call({ requests: [observed(rows[3]), observed(rows[3])] }, "k2")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await call({ requests: Array.from({ length: 51 }, () => observed(rows[3])) }, "k3")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await call({ requests: [observed(rows[3])], extra: true }, "k4")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await call({ requests: [observed(rows[3])] }, "k".repeat(136))).toMatchObject({ ok: false, code: "invalid_tool_args" });
});

test("an AI never removes a post on its own: a moderator's own AI waits for their Yes in Polynet; members and the agent can't ask", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const as = (subject: string, userId: any, principalKind: any = "external_mcp") => (toolName: any, input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind,
    evidenceSurface: principalKind === "external_mcp" ? "external_mcp" : "community_concierge",
    ...(principalKind === "community_agent" ? { mountedCommunityId: f.communityId } : {}), toolName, input });
  const owner = as(f.ownerSubject, f.ownerId);
  const member = as(f.memberSubject, f.memberId);
  const refs: string[] = [];
  for (const [i, text] of ["one", "two", "three"].entries()) {
    await nextMinute(t);
    const posted = await owner("polynet_write", { path: "/communities/canonical-community/channels/general/", mode: "create", content: { text }, idempotency_key: `post-${i}` });
    expect(posted.ok, JSON.stringify(posted)).toBe(true);
    refs.push((posted as any).value.ref);
  }
  const remove = (who: any, selection: unknown, key = "remove") => who("polynet_call", { operation: "community.interaction.remove", version: 1,
    target: "/communities/canonical-community/capabilities/community.interaction.remove.json", input: { refs: selection }, idempotency_key: key });
  const capabilities = async (who: any) => ((await who("polynet_list", { path: "/communities/canonical-community/capabilities/" })).value.entries as any[])
    .map(e => String(e.path).split("/").pop());
  // A plain member neither sees nor runs it; nor does the community agent.
  expect(await capabilities(member)).not.toContain("community.interaction.remove.json");
  expect(await remove(member, refs.slice(0, 1))).toMatchObject({ ok: false, code: "operation_not_found" });
  expect(await remove(as(f.ownerSubject, f.ownerId, "community_agent"), refs.slice(0, 1))).toMatchObject({ ok: false, code: "operation_not_found" });
  await makeModerator(t, f);
  expect(await capabilities(member)).toEqual(expect.arrayContaining(["community.interaction.remove.json", "community.admission.approve.json"]));
  // A moderator's AI is answered waiting_for_person, with where the person says Yes in Polynet; nothing is removed yet.
  const asked = await remove(member, [refs[0], refs[1]]);
  expect(asked, JSON.stringify(asked)).toMatchObject({ ok: true, value: { status: "waiting_for_person", question: "Remove these 2 posts? They can't be brought back.",
    approve_in_polynet: expect.stringContaining("/c/canonical-community/") } });
  expect((await remove(owner, [refs[2]], "owner")) as any).toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  const live = await t.run(async ctx => (await ctx.db.query("communityInteractionRoots").collect()).filter(r => r.status === "live").length);
  expect(live).toBe(3);
  expect(await remove(member, [], "k1")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await remove(member, [refs[2], refs[2]], "k2")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await remove(member, ["not-a-ref"], "k3")).toMatchObject({ ok: false, code: "invalid_tool_args" });
});

test("a person's own AI and site share a budget of writes a minute; keeping a site alive doesn't count", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const as = (subject: string, userId: any, principalKind: any) => (toolName: any, input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind,
    evidenceSurface: "external_mcp",
    ...(principalKind === "community_app" ? { mountedCommunityId: f.communityId } : {}), toolName, input });
  const posted = await as(f.ownerSubject, f.ownerId, "external_mcp")("polynet_write", {
    path: "/communities/canonical-community/channels/general/", mode: "create", content: { text: "react to me" }, idempotency_key: "owner-post" });
  const ref = (posted as any).value.ref;
  const react = (principalKind: any, i: number) => as(f.memberSubject, f.memberId, principalKind)("polynet_call", {
    operation: "community.interaction.react", version: 1, target: "/communities/canonical-community/capabilities/community.interaction.react.json",
    input: { ref, emoji: "🔥", on: i % 2 === 0 }, idempotency_key: `react-${i}` });
  const markRead = () => as(f.memberSubject, f.memberId, "external_mcp")("polynet_call", {
    operation: "community.channel.mark_read", version: 1, target: "/communities/canonical-community/capabilities/community.channel.mark_read.json",
    input: { channel: "general" }, idempotency_key: "read" });
  // The site and the MCP draw on one budget of reactions.
  for (let i = 0; i < BUDGET_LIMITS.light.perMinute; i++) expect(await react(i % 2 ? "community_app" : "external_mcp", i), `write ${i}`).toMatchObject({ ok: true });
  const refused = await react("external_mcp", BUDGET_LIMITS.light.perMinute);
  expect(refused).toMatchObject({ ok: false, code: "rate_limited", value: { retry_after_ms: expect.any(Number), budget: "light", window: "minute" } });
  expect((refused as any).value.retry_after_ms).toBeLessThanOrEqual(60_000);
  // The same call sent again is not a second one.
  expect(await react("external_mcp", BUDGET_LIMITS.light.perMinute - 1)).toMatchObject({ ok: true });
  // Reads and read positions still work.
  expect(await markRead()).toMatchObject({ ok: true });
  expect(await as(f.memberSubject, f.memberId, "external_mcp")("polynet_list", { path: "/communities/canonical-community/channels/" })).toMatchObject({ ok: true });
  // Posts are a different budget: out of reactions, the member can still post.
  expect(await as(f.memberSubject, f.memberId, "external_mcp")("polynet_write", {
    path: "/communities/canonical-community/channels/general/", mode: "create", content: { text: "still here" }, idempotency_key: "member-post" })).toMatchObject({ ok: true });
  // A minute on, the budget is back.
  await nextMinute(t);
  expect(await react("external_mcp", BUDGET_LIMITS.light.perMinute + 1)).toMatchObject({ ok: true });
});

test("the published polynet_call schema covers every input any role's actions accept, and calls answer in its output shape", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const callSchema = POLYNET_CANONICAL_TOOL_DEFINITIONS.polynet_call;
  const published = Object.keys((callSchema.inputSchema as any).properties.input.properties);
  const as = (subject: string, userId: any, principalKind: any) => (toolName: any, input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind, evidenceSurface: "external_mcp",
    ...(principalKind === "community_app" ? { mountedCommunityId: f.communityId } : {}), toolName, input });
  const owner = as(f.ownerSubject, f.ownerId, "external_mcp");
  const memberMcp = as(f.memberSubject, f.memberId, "external_mcp");
  const memberSite = as(f.memberSubject, f.memberId, "community_app");
  const accepted = async (who: any) => {
    const listed = await who("polynet_list", { path: "/communities/canonical-community/capabilities/" });
    const keys: Record<string, string[]> = {};
    for (const entry of (listed as any).value.entries) {
      const read = await who("polynet_read", { path: entry.path });
      const definition = JSON.parse((read as any).value.body);
      keys[definition.operation] = [...(definition.input?.required ?? []), ...(definition.input?.optional ?? [])];
    }
    return keys;
  };
  const everyRole = { ...(await accepted(memberSite)), ...(await accepted(memberMcp)), ...(await accepted(owner)) };
  await makeModerator(t, f);
  Object.assign(everyRole, await accepted(memberMcp));
  expect(Object.keys(everyRole)).toEqual(expect.arrayContaining(["community.interaction.react", "community.lesson.set_done",
    "community.channel.mark_read", "community.presence.heartbeat", "community.typing.set", "community.interaction.remove",
    "community.admission.approve", "community.character.delete"]));
  for (const [operation, keys] of Object.entries(everyRole)) {
    for (const key of keys) expect(published, `${operation} accepts ${key}`).toContain(key);
  }
  // Answers carry what the published output requires.
  const required = (callSchema.outputSchema as any).required as string[];
  const posted = await owner("polynet_write", { path: "/communities/canonical-community/channels/general/", mode: "create", content: { text: "hi" }, idempotency_key: "p" });
  const ref = (posted as any).value.ref;
  const call = (who: any, operation: string, input: Record<string, unknown>, key: string) => who("polynet_call", {
    operation, version: 1, target: `/communities/canonical-community/capabilities/${operation}.json`, input, idempotency_key: key });
  const answers = [
    await call(memberMcp, "community.interaction.react", { ref, emoji: "🔥", on: true }, "a1"),
    await call(memberMcp, "community.channel.mark_read", { channel: "general" }, "a2"),
    await call(memberSite, "community.presence.heartbeat", {}, "a3"),
    await call(memberSite, "community.typing.set", { channel: "general", on: true }, "a4"),
  ];
  // What waits for the person's Yes answers waiting_for_person; what only a person does answers with the refusal, in the error shape.
  expect(await call(memberMcp, "community.interaction.remove", { refs: [ref] }, "a5")).toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  for (const answer of answers) {
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    for (const key of required) expect((answer as any).value, `${(answer as any).value?.operation} answers ${key}`).toHaveProperty(key);
  }
});

test("owners and admins run the community itself through their own AI; owner-only fields stay owner-only", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const admin = await createAdminFixture(t, f);
  await t.run(ctx => ctx.db.patch(f.communityId, { oneLiner: "Runs at dawn", about: "We run." } as any));
  const as = (subject: string, userId: any, slug = "canonical-community") => ({
    read: (path: string) => executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId,
      principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName: "polynet_read", input: { path: `/communities/${slug}/${path}` } }),
    // personSaidYes: as the person's Yes in Polynet runs it (convex/communityGuideQuestions.ts).
    call: (operation: string, input: Record<string, unknown>, key: string, personSaidYes = false) => executePolynetCanonicalTool({
      ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind: "external_mcp", evidenceSurface: "external_mcp",
      toolName: "polynet_call", input: { operation, version: 1, target: `/communities/${slug}/capabilities/${operation}.json`, input, idempotency_key: key },
      ...(personSaidYes ? { personSaidYes: true } : {}) }),
  });
  const owner = as(f.ownerSubject, f.ownerId);
  const adminAi = as(admin.authSubject, admin.userId);
  const memberAi = as(f.memberSubject, f.memberId);
  const settings = async (who = owner) => JSON.parse(((await who.read("builder/community.json")) as any).value.body);

  const before = await settings();
  expect(before).toMatchObject({ name: "Canonical community", slug: "canonical-community", one_liner: "Runs at dawn", about: "We run.",
    visibility: "unlisted", join_mode: "open", agent_instructions: "", handbook: { approved_md: null, draft_md: null } });

  // The owner renames and rewrites the one-liner; the about it didn't mention stays.
  const renamed = await owner.call("community.settings.update", { expected_revision: before.settings_revision, name: "Dawn Runners", one_liner: "Five runs a week" }, "s1");
  expect(renamed, JSON.stringify(renamed)).toMatchObject({ ok: true, value: { ok: true, operation: "community.settings.update",
    result: { name: "Dawn Runners", one_liner: "Five runs a week", about: "We run." }, receipt: { authority_lane: "builder", relation: "owner" } } });
  // The same call replays; a change against an old revision is refused.
  expect(await owner.call("community.settings.update", { expected_revision: before.settings_revision, name: "Dawn Runners", one_liner: "Five runs a week" }, "s1"))
    .toMatchObject({ ok: true, value: { result: { name: "Dawn Runners" } } });
  expect(await owner.call("community.settings.update", { expected_revision: before.settings_revision, about: "Stale" }, "s2"))
    .toMatchObject({ ok: false, code: "community_settings_conflict" });

  // An admin may change the one-liner and about, not the name or visibility.
  const current = await settings(adminAi);
  expect(await adminAi.call("community.settings.update", { expected_revision: current.settings_revision, about: "We run, all paces." }, "a1"))
    .toMatchObject({ ok: true, value: { result: { about: "We run, all paces.", name: "Dawn Runners" } } });
  const next = await settings(adminAi);
  expect(await adminAi.call("community.settings.update", { expected_revision: next.settings_revision, name: "Admin's name" }, "a2"))
    .toMatchObject({ ok: false, code: "owner_only" });
  expect(await adminAi.call("community.settings.update", { expected_revision: next.settings_revision, visibility: "published" }, "a3"))
    .toMatchObject({ ok: false, code: "owner_only" });

  // How people join, the agent's instructions and the handbook.
  expect(await adminAi.call("community.join_mode.set", { mode: "approval" }, "j1")).toMatchObject({ ok: true, value: { result: { entry_policy: "approval" } } });
  // The call that made the change, sent again with its key, gets its own answer back.
  expect(await adminAi.call("community.join_mode.set", { mode: "approval" }, "j1")).toMatchObject({ ok: true, value: { result: { entry_policy: "approval" } } });
  // Asked again when it already needs approval: nothing changes, and it says so with where opening is done.
  expect(await adminAi.call("community.join_mode.set", { mode: "approval" }, "j2")).toMatchObject({ ok: false, code: "nothing_to_change",
    message: expect.stringContaining("Joining already needs approval, so nothing changed.") });
  // Opening lets in everyone who is waiting and can't be taken back: it waits for the person's Yes in Polynet.
  const opening = await adminAi.call("community.join_mode.set", { mode: "open" }, "j-open");
  expect(opening, JSON.stringify(opening)).toMatchObject({ ok: true, value: { status: "waiting_for_person", question: expect.stringContaining("Open the community to everyone?") } });
  expect(await t.run(async ctx => (await ctx.db.get(f.communityId) as any).entryPolicy)).toBe("approval");
  // The guide's instructions wait for the Yes too; after it, they are set.
  expect(await owner.call("community.agent.instructions.set", { text: "Keep answers short. Point new runners to the Tuesday easy run." }, "i1"))
    .toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  expect(await owner.call("community.agent.instructions.set", { text: "Keep answers short. Point new runners to the Tuesday easy run." }, "i1", true))
    .toMatchObject({ ok: true, value: { result: { instructions: "Keep answers short. Point new runners to the Tuesday easy run." } } });
  expect(await owner.call("community.handbook.save_draft", { text: "# Start here\nCome on Tuesday." }, "h1"))
    .toMatchObject({ ok: true, value: { result: { draft_md: "# Start here\nCome on Tuesday.", approved_md: null } } });
  // Publishing to every member waits for the person's Yes in Polynet; after it, it is published.
  expect(await adminAi.call("community.handbook.approve", { text: "# Start here\nCome on Tuesday." }, "h2"))
    .toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  expect((await settings()).handbook.approved_md).toBeNull();
  expect(await adminAi.call("community.handbook.approve", { text: "# Start here\nCome on Tuesday." }, "h2", true))
    .toMatchObject({ ok: true, value: { result: { approved_md: "# Start here\nCome on Tuesday." } } });
  expect(await settings()).toMatchObject({ join_mode: "approval", agent_instructions: "Keep answers short. Point new runners to the Tuesday easy run.",
    handbook: { approved_md: "# Start here\nCome on Tuesday." } });
  // Members read the approved handbook.
  expect(JSON.stringify(await memberAi.read("handbook.md"))).toContain("Come on Tuesday.");

  // A member's own AI neither sees nor runs any of it.
  expect(await memberAi.read("builder/community.json")).toMatchObject({ ok: false });
  for (const [operation, input] of [["community.settings.update", { expected_revision: 0, about: "x" }], ["community.join_mode.set", { mode: "open" }],
    ["community.agent.instructions.set", { text: "x" }], ["community.handbook.save_draft", { text: "x" }], ["community.handbook.approve", { text: "x" }]] as const) {
    expect(await memberAi.call(operation, input, `m-${operation}`)).toMatchObject({ ok: false, code: "operation_not_found" });
  }
  // Bad input is refused before anything changes.
  const latest = await settings();
  expect(await owner.call("community.settings.update", { expected_revision: latest.settings_revision }, "b1")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await owner.call("community.settings.update", { expected_revision: latest.settings_revision, visibility: "secret" }, "b2")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await owner.call("community.join_mode.set", { mode: "paid" }, "b3")).toMatchObject({ ok: false, code: "invalid_tool_args" });

  // A new address: the community answers there.
  expect(await owner.call("community.settings.update", { expected_revision: latest.settings_revision, slug: "dawn-runners" }, "s3"))
    .toMatchObject({ ok: true, value: { result: { slug: "dawn-runners" } } });
  expect(JSON.parse(((await as(f.ownerSubject, f.ownerId, "dawn-runners").read("builder/community.json")) as any).value.body)).toMatchObject({ slug: "dawn-runners" });
  // The rename's answer was lost: the same call at the new address replays it.
  const moved = as(f.ownerSubject, f.ownerId, "dawn-runners");
  expect(await moved.call("community.settings.update", { expected_revision: latest.settings_revision, slug: "dawn-runners" }, "s3"))
    .toMatchObject({ ok: true, value: { result: { slug: "dawn-runners" } } });
  // A handbook longer than the limit is refused, never cut.
  expect(await moved.call("community.handbook.approve", { text: "x".repeat(6_001) }, "h-long")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(JSON.parse(((await moved.read("builder/community.json")) as any).value.body).handbook.approved_md).toBe("# Start here\nCome on Tuesday.");
});

// builder/analytics.json: the Analytics page's numbers, for whoever may manage
// the community (the page's own rule), read through the page's own query.
test("hosts' guide and own AI read the Analytics page's numbers; members, moderators and the channel guide get not-found", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T20:00:00.000Z"));
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const admin = await createAdminFixture(t, f);
  const now = Date.now();
  await t.run(async (ctx) => {
    // Visits to the join page: three this week, two more earlier this month; one started joining.
    for (const daysAgo of [1, 2, 3, 10, 20]) await ctx.db.insert("communityAnalyticsEvents", { communityId: f.communityId, eventType: "funnel_visit", createdAt: now - daysAgo * 86_400_000 });
    await ctx.db.insert("communityAnalyticsEvents", { communityId: f.communityId, eventType: "funnel_join_started", createdAt: now - 2 * 86_400_000 });
    // The admin joined twelve days ago: new this month, not this week.
    const joined = await (ctx.db as any).query("communityMemberships").withIndex("by_community_user", (q: any) => q.eq("communityId", f.communityId).eq("userId", admin.userId)).unique();
    await ctx.db.patch(joined._id, { createdAt: now - 12 * 86_400_000 });
  });
  const path = "/communities/canonical-community/builder/analytics.json";
  const run = (subject: string, userId: any, principalKind: string, evidenceSurface: string, toolName: "polynet_read" | "polynet_list" = "polynet_read", at = path) =>
    executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind: principalKind as any,
      evidenceSurface: evidenceSurface as any, mountedCommunityId: f.communityId, toolName, input: { path: at } });
  const page = async (subject: string, range: string) => t.withIdentity({ subject }).query(api.communityAdmin.getCommunityAnalyticsSnapshot, { communityId: f.communityId, range });

  for (const [subject, userId] of [[f.ownerSubject, f.ownerId], [admin.authSubject, admin.userId]] as const) {
    const [page30, page7] = [await page(subject, "30d"), await page(subject, "7d")];
    for (const [principalKind, evidenceSurface] of [["community_agent_for_member", "member_agent_dock"], ["external_mcp", "external_mcp"]]) {
      const read = await run(subject, userId, principalKind, evidenceSurface);
      expect(read, JSON.stringify(read)).toMatchObject({ ok: true, value: { writable: false, truncated: false } });
      const doc = JSON.parse((read as any).value.body);
      expect(doc).toMatchObject({ as_of: "2026-11-18T20:00:00.000Z", members: page30.summary.total_members, monthly_revenue: "None: no paid plans yet",
        by_plan: page30.summary.plans.map((plan: any) => ({ plan: plan.name, members: plan.members })) });
      for (const [key, snapshot, from] of [["last_30_days", page30, "2026-10-19"], ["last_7_days", page7, "2026-11-11"]] as const) {
        const s = snapshot.summary;
        expect(doc[key]).toEqual({ from, to: "2026-11-18", new_members: s.new_members_window,
          active: `${s.active_members_window} of ${s.total_members} (${Math.round((s.active_members_window / s.total_members) * 100)}%)`,
          visits_to_the_join_page: s.page_visits_window, started_joining: s.join_starts_window,
          join_rate: `${Math.round((s.new_members_window / s.page_visits_window) * 100)}% of visitors` });
      }
      expect([doc.last_30_days.visits_to_the_join_page, doc.last_7_days.visits_to_the_join_page, doc.last_7_days.started_joining]).toEqual([5, 3, 1]);
      expect([doc.last_30_days.new_members, doc.last_30_days.join_rate, doc.last_7_days.new_members]).toEqual([1, "20% of visitors", 0]);
    }
    // The builder directory lists it for hosts.
    const listed = await run(subject, userId, "community_agent_for_member", "member_agent_dock", "polynet_list", "/communities/canonical-community/builder/");
    expect((listed as any).value.entries.map((entry: any) => entry.path)).toContain(path);
  }

  // A member's guide, a member's own AI, and the guide tagged in a channel (even by the owner) get not-found.
  for (const [subject, userId, principalKind, evidenceSurface] of [
    [f.memberSubject, f.memberId, "community_agent_for_member", "member_agent_dock"],
    [f.memberSubject, f.memberId, "external_mcp", "external_mcp"],
    [f.ownerSubject, f.ownerId, "community_agent", "community_concierge"],
  ] as const) {
    expect(await run(subject, userId, principalKind, evidenceSurface)).toMatchObject({ ok: false, code: "semantic_not_found" });
  }
  await expect(page(f.memberSubject, "30d")).rejects.toThrow();
  // A moderator, like on the page, neither reads it nor sees it listed.
  await makeModerator(t, f);
  expect(await run(f.memberSubject, f.memberId, "external_mcp", "external_mcp")).toMatchObject({ ok: false, code: "semantic_not_found" });
  const moderatorBuilder = await run(f.memberSubject, f.memberId, "external_mcp", "external_mcp", "polynet_list", "/communities/canonical-community/builder/");
  expect(JSON.stringify(moderatorBuilder)).not.toContain("analytics.json");
  await expect(page(f.memberSubject, "30d")).rejects.toThrow();
});

test("a change to the community and its receipt commit together; a retry after a failure makes it once", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const call = (input: Record<string, unknown>, key: string) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject: f.ownerSubject })), authSubject: f.ownerSubject, userId: f.ownerId,
    principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName: "polynet_call",
    input: { operation: "community.settings.update", version: 1, target: "/communities/canonical-community/capabilities/community.settings.update.json", input, idempotency_key: key } });
  const revision = async () => (await t.run(ctx => ctx.db.get(f.communityId)) as any).settingsRevision ?? 0;
  const before = await revision();
  // The receipt can't be completed: the change is rolled back with it.
  const handler = vi.spyOn(completeCanonicalOperationReceiptInternal as any, "_handler").mockImplementationOnce(async () => { throw new Error("simulated_completion_failure"); });
  expect(await call({ expected_revision: before, one_liner: "Once only" }, "k")).toMatchObject({ ok: false });
  handler.mockRestore();
  expect(await revision()).toBe(before);
  expect((await t.run(ctx => ctx.db.get(f.communityId)) as any).oneLiner ?? null).toBeNull();
  // The retry makes the change once, and replays after that.
  expect(await call({ expected_revision: before, one_liner: "Once only" }, "k")).toMatchObject({ ok: true, value: { result: { one_liner: "Once only" } } });
  expect(await revision()).toBe(before + 1);
  expect(await call({ expected_revision: before, one_liner: "Once only" }, "k")).toMatchObject({ ok: true, value: { result: { one_liner: "Once only" } } });
  expect(await revision()).toBe(before + 1);
});

test("people: an owner's or admin's AI unbans; re-roling, removing and banning wait for the person's Yes in Polynet", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const admin = await createAdminFixture(t, f);
  const extra = await t.run(async ctx => {
    const join = async (handle: string, role: "member" | "moderator") => {
      const userId = await ctx.db.insert("users", { authSubject: `${handle}-subject`, displayName: handle, handle, normalizedHandle: handle, createdAt: 1, updatedAt: 1 });
      const membershipId = await ctx.db.insert("communityMemberships", { communityId: f.communityId, userId, role, accessSource: "free_grant", state: "active",
        activationSequence: 1, activatedAt: 1, createdAt: 1, updatedAt: 1 });
      return { userId, membershipId, authSubject: `${handle}-subject` };
    };
    return { mod: await join("mod", "moderator"), payer: await join("payer", "member"), quiet: await join("quiet", "member"),
      outsider: await ctx.db.insert("users", { authSubject: "outsider-subject", createdAt: 1, updatedAt: 1 }) };
  });
  // The payer has a live Stripe subscription.
  await t.run(async ctx => {
    const pricePointId = await ctx.db.insert("communityPricePoints", { communityId: f.communityId, billingPeriod: "monthly", name: "Monthly",
      amountBaseUnits: 1_000, currency: "usd", currencyDecimals: 2, isCurrent: true, createdAt: 1, updatedAt: 1 });
    await ctx.db.insert("communitySubscriptions", { communityId: f.communityId, userId: extra.payer.userId, membershipId: extra.payer.membershipId,
      pricePointId, source: "stripe", status: "active", providerSubscriptionId: "sub_123", providerAccountId: "acct_1",
      cancelAtPeriodEnd: false, createdAt: 1, updatedAt: 1 });
  });
  const as = (subject: string, userId: any, principalKind: any = "external_mcp") => ({
    list: (path: string) => executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind,
      evidenceSurface: principalKind === "external_mcp" ? "external_mcp" : "community_concierge",
      ...(principalKind === "community_agent" ? { mountedCommunityId: f.communityId } : {}), toolName: "polynet_list", input: { path: `/communities/canonical-community/${path}` } }),
    // yes: as the person's Yes in Polynet runs it (convex/communityGuideQuestions.ts).
    call: (operation: string, input: Record<string, unknown>, key: string, yes = false) => executePolynetCanonicalTool({
      ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind: "external_mcp", evidenceSurface: "external_mcp",
      toolName: "polynet_call", input: { operation, version: 1, target: `/communities/canonical-community/capabilities/${operation}.json`, input, idempotency_key: key },
      ...(yes ? { personSaidYes: true } : {}) }),
  });
  const owner = as(f.ownerSubject, f.ownerId);
  const adminAi = as(admin.authSubject, admin.userId);
  const modAi = as(extra.mod.authSubject, extra.mod.userId);
  const memberAi = as(f.memberSubject, f.memberId);
  const ref = (id: any) => `user:${id}`;

  // A role change waits for the person's Yes in Polynet. After it, the Members page's rules apply.
  expect(await adminAi.call("community.members.set_role", { members: [ref(extra.quiet.userId)], role: "moderator" }, "r0"))
    .toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  // Roles: only the owner makes admins.
  expect(await adminAi.call("community.members.set_role", { members: [ref(extra.quiet.userId)], role: "admin" }, "r1", true))
    .toMatchObject({ ok: true, value: { result: { failed: 1, results: [{ ok: false, code: "owner_only" }] } } });
  // Someone who isn't a member is refused; the rest of the selection still goes through.
  const reroled = await adminAi.call("community.members.set_role", { members: [ref(extra.quiet.userId), ref(extra.outsider)], role: "moderator" }, "r2", true);
  expect(reroled, JSON.stringify(reroled)).toMatchObject({ ok: true, value: { receipt: { authority_lane: "builder" }, result: { succeeded: 1, failed: 1,
    results: [{ ok: true }, { member: ref(extra.outsider), ok: false, code: "member_not_found" }] } } });
  expect(await modAi.call("community.members.set_role", { members: [ref(f.memberId)], role: "member" }, "r-mod")).toMatchObject({ ok: false });
  // The owner's role is fixed: said before anyone is asked.
  expect(await owner.call("community.members.set_role", { members: [ref(f.ownerId)], role: "member" }, "r3"))
    .toMatchObject({ ok: false, code: "owner_fixed" });

  // Removing and banning wait for the person's Yes in Polynet: the AI is told so, and nobody is touched.
  const active = (id: any) => t.run(async ctx => (await ctx.db.query("communityMemberships").collect()).some(m => String(m.userId) === String(id) && m.state === "active"));
  const one = await adminAi.call("community.members.remove", { members: [ref(extra.quiet.userId)] }, "rm1");
  expect(one, JSON.stringify(one)).toMatchObject({ ok: true, value: { status: "waiting_for_person", approve_in_polynet: "https://polynet.test/c/canonical-community/home" } });
  const several = await adminAi.call("community.members.remove", { members: [ref(extra.payer.userId), ref(extra.quiet.userId)] }, "rm2");
  expect(several).toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  const banned = await owner.call("community.members.ban", { members: [ref(f.memberId)], reason: "Spam" }, "b1");
  expect(banned, JSON.stringify(banned)).toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
  // Someone who isn't a member is refused by name, before anyone is asked.
  expect(await owner.call("community.members.ban", { members: [ref(extra.outsider)] }, "b2")).toMatchObject({ ok: false, code: "member_not_found" });
  for (const id of [extra.quiet.userId, extra.payer.userId, f.memberId]) expect(await active(id)).toBe(true);
  expect(await t.run(async ctx => (await ctx.db.query("communityBlocks" as any).collect()).length)).toBe(0);
  // A moderator's AI can't ask at all.
  expect(await modAi.call("community.members.ban", { members: [ref(f.memberId)] }, "b-mod")).toMatchObject({ ok: false });
  // Lifting a ban takes nothing from anyone, so an AI still does it.
  expect(await owner.call("community.members.unban", { members: [ref(f.memberId)] }, "u1")).toMatchObject({ ok: true });

  // Bad selections are refused whole.
  // A handle names a person now, so a name that is nobody is refused by that name.
  expect(await owner.call("community.members.remove", { members: ["not-a-ref"] }, "x1")).toMatchObject({ ok: false, code: "member_not_found", message: expect.stringContaining('"not-a-ref"') });
  expect(await owner.call("community.members.remove", { members: [42] }, "x1b")).toMatchObject({ ok: false, code: "invalid_tool_args" });
  expect(await owner.call("community.members.set_role", { members: [ref(f.memberId)], role: "owner" }, "x2")).toMatchObject({ ok: false, code: "invalid_tool_args" });
});

test("a person's own AI posts as them: their post, editable, replies on the post's path, clean refusals", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const as = (subject: string, userId: any) => (toolName: any, input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName, input });
  const member = as(f.memberSubject, f.memberId);
  const owner = as(f.ownerSubject, f.ownerId);
  const posted = await member("polynet_write", { path: "/communities/canonical-community/channels/general/", mode: "create", content: { text: "From my Claude" }, idempotency_key: "p1" });
  expect(posted, JSON.stringify(posted)).toMatchObject({ ok: true });
  const ref = (posted as any).value.ref as string;
  const rootId = ref.split(":").pop()!;
  // Stored as the member, not the community agent.
  const root = await t.run(ctx => ctx.db.get(rootId as any)) as any;
  expect(root).toMatchObject({ actorType: "human", actorUserId: f.memberId });
  // They edit it like any post of theirs.
  expect(await member("polynet_write", { path: `/communities/canonical-community/channels/general/${ref}.md`, mode: "update", content: { text: "From my Claude, edited" }, idempotency_key: "e1" }))
    .toMatchObject({ ok: true });
  // A reply on the post's own path, and on the channel with root_id.
  const onPath = await member("polynet_write", { path: `/communities/canonical-community/channels/general/${ref}/`, mode: "append", content: { text: "Reply on the post" }, idempotency_key: "r1" });
  expect(onPath, JSON.stringify(onPath)).toMatchObject({ ok: true });
  expect(await member("polynet_write", { path: "/communities/canonical-community/channels/general/", mode: "append", content: { text: "Reply on the channel", root_id: rootId }, idempotency_key: "r2" }))
    .toMatchObject({ ok: true });
  expect(await member("polynet_write", { path: `/communities/canonical-community/channels/general/${ref}/`, mode: "append", content: { text: "x", root_id: "someotherpost" }, idempotency_key: "r3" }))
    .toMatchObject({ ok: false, code: "invalid_tool_args" });
  // Someone else editing it gets a clean refusal: the domain's code, a sentence, no stack.
  const refused = await owner("polynet_write", { path: `/communities/canonical-community/channels/general/${ref}.md`, mode: "update", content: { text: "Not mine" }, idempotency_key: "e2" });
  expect(refused).toMatchObject({ ok: false, code: "interaction_edit_forbidden", message: "You can only edit your own posts." });
  expect(JSON.stringify(refused)).not.toMatch(/Uncaught| at |\.ts:/);
  // A capability names the community it was read in.
  for (const slug of ["canonical-community"]) {
    const read = await member("polynet_read", { path: `/communities/${slug}/capabilities/community.interaction.react.json` });
    expect(JSON.parse((read as any).value.body).target).toBe(`/communities/${slug}/capabilities/community.interaction.react.json`);
  }
});

test("asking to change where members spend time was retired with custom sites: it isn't offered", async () => {
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const ctx = executionContext(t.withIdentity({ subject: f.ownerSubject }));
  const call = await executePolynetCanonicalTool({ ctx, authSubject: f.ownerSubject, userId: f.ownerId, principalKind: "external_mcp",
    evidenceSurface: "external_mcp", toolName: "polynet_call", input: { operation: "community.member_experience.request", version: 1,
      target: "/communities/canonical-community/capabilities/community.member_experience.request.json", input: { to: "site" }, idempotency_key: "x1" } });
  expect(call).toMatchObject({ ok: false, code: "operation_not_found" });
  const read = await executePolynetCanonicalTool({ ctx, authSubject: f.ownerSubject, userId: f.ownerId, principalKind: "external_mcp",
    evidenceSurface: "external_mcp", toolName: "polynet_read", input: { path: "/communities/canonical-community/capabilities/community.member_experience.request.json" } });
  expect(read).toMatchObject({ ok: false });
});


// Personal memory (shared/personalMemory.ts): written only in the member's own
// private talk, read only by that member.
test("personal memory is the member's own: written in their private talk, read by them only", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const nowMs = 1_760_000_000_000;
  const run = async (userId: any, runId: string, communityId: any) => await t.run(async (ctx: any) => {
    const threadId = await ctx.db.insert("threads", { ownerId: userId, titleSource: "auto", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("runtimeRuns", { ownerId: userId, threadId, runId, lane: "platform", communityId, status: "running",
      lastEventSeq: 0, startedAt: nowMs, createdAt: nowMs, updatedAt: nowMs });
  });
  await run(f.memberId, "member-talk", f.communityId);
  await run(f.ownerId, "owner-talk", f.communityId);
  const base = "/communities/canonical-community/";
  const memoryPath = `${base}members/me/memory.md`;
  const target = `${base}capabilities/member.memory.remember.json`;
  const as = (subject: string, userId: any, principalKind: "community_agent_for_member" | "community_agent" | "external_mcp", runId?: string) =>
    (toolName: "polynet_list" | "polynet_read" | "polynet_call", input: Record<string, unknown>) =>
      executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })), authSubject: subject, userId, principalKind,
        mountedCommunityId: f.communityId, evidenceSurface: principalKind === "community_agent_for_member" ? "member_agent_dock" : "external_mcp",
        toolName, input, ...(runId ? { runId } : {}) });
  const remember = (operations: unknown[], idempotencyKey: string) =>
    ({ target, operation: "member.memory.remember", version: 1, idempotencyKey, input: { operations } });

  const memberTalk = as(f.memberSubject, f.memberId, "community_agent_for_member", "member-talk");
  // Discoverable in the member's private talk.
  const caps = await memberTalk("polynet_list", { path: `${base}capabilities/` });
  expect(JSON.stringify(caps)).toContain("member.memory.remember");
  const saved = await memberTalk("polynet_call", remember([{ action: "add", content: "Climbs on Tuesdays." }, { action: "add", content: "Keep answers short." }], "pm-1"));
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
  expect(JSON.stringify(saved)).toContain("Keep answers short.");
  const read = await memberTalk("polynet_read", { path: memoryPath });
  expect((read as any).value.body).toContain("- Climbs on Tuesdays.");
  const listing = await memberTalk("polynet_list", { path: `${base}members/me/` });
  expect(JSON.stringify(listing)).toContain(memoryPath);

  // A run that isn't this member's in this community can't write it.
  const borrowed = await as(f.memberSubject, f.memberId, "community_agent_for_member", "owner-talk")("polynet_call",
    remember([{ action: "add", content: "Injected." }], "pm-2"));
  expect(borrowed).toMatchObject({ ok: false, code: "private_talk_required" });

  // The owner reads only their own (empty) memory; the guide in a channel and
  // a harness can't read or write it.
  const ownersOwn = await as(f.ownerSubject, f.ownerId, "community_agent_for_member", "owner-talk")("polynet_read", { path: memoryPath });
  expect((ownersOwn as any).value.body).toContain("_Nothing yet._");
  expect(JSON.stringify(ownersOwn)).not.toContain("Tuesdays");
  const channelGuide = as(f.ownerSubject, f.ownerId, "community_agent");
  expect(await channelGuide("polynet_read", { path: memoryPath })).toMatchObject({ ok: false });
  expect(await channelGuide("polynet_call", remember([{ action: "add", content: "x" }], "pm-3"))).toMatchObject({ ok: false, code: "operation_not_found" });
  expect(await as(f.memberSubject, f.memberId, "external_mcp", "member-talk")("polynet_call", remember([{ action: "add", content: "x" }], "pm-4")))
    .toMatchObject({ ok: false, code: "operation_not_found" });

  // A retried write isn't applied twice.
  await memberTalk("polynet_call", remember([{ action: "patch", old_text: "short", content: "very short" }], "pm-retry"));
  await memberTalk("polynet_call", remember([{ action: "patch", old_text: "short", content: "very short" }], "pm-retry"));
  expect(((await memberTalk("polynet_read", { path: memoryPath })) as any).value.body).toContain("- Keep answers very short.");

  // On the Agent page (a community conversation), the guide saves with its
  // named tool: no community, no target, no key; the conversation's community is used.
  const onPage = (toolName: string, args: Record<string, unknown>) => runAgentTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })),
    userId: f.memberId, authSubject: f.memberSubject, runId: "member-talk", communityId: f.communityId, communityBoundConversation: true, toolName,
    args, evidenceSurface: "member_agent_dock" });
  const viaPage = await onPage("polynet_remember", { operations: [{ action: "add", content: "Training for a V6 by March." }] });
  expect(viaPage.status, JSON.stringify(viaPage)).toBe("ok");
  expect(((await memberTalk("polynet_read", { path: memoryPath })) as any).value.body).toContain("- Training for a V6 by March.");
  // The general call it stands for is not the guide's to make.
  const direct = await onPage("polynet_call", remember([{ action: "add", content: "Direct." }], "pm-page-direct"));
  expect(direct).toMatchObject({ status: "error", errorCode: "tool_not_in_lens" });
  expect(((await memberTalk("polynet_read", { path: memoryPath })) as any).value.body).not.toContain("Direct.");

  // Forget: remove one, then clear.
  await memberTalk("polynet_call", remember([{ action: "remove", old_text: "Tuesdays" }], "pm-5"));
  expect(((await memberTalk("polynet_read", { path: memoryPath })) as any).value.body).not.toContain("Tuesdays");
  await memberTalk("polynet_call", remember([{ action: "clear" }], "pm-6"));
  expect(((await memberTalk("polynet_read", { path: memoryPath })) as any).value.body).toContain("_Nothing yet._");
});

// The lens table (shared/lens.ts) is the one place that says who sees and does
// what. This grid holds it to what the executor actually does: every lens, every
// view it governs, every action.
test("lens grid: what each lens reads and may do is exactly what the lens table says", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const base = "/communities/canonical-community";
  const callers = {
    member_private: { subject: f.memberSubject, userId: f.memberId, principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock" },
    builder_private: { subject: f.ownerSubject, userId: f.ownerId, principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock" },
    member_own_ai: { subject: f.memberSubject, userId: f.memberId, principalKind: "external_mcp", evidenceSurface: "external_mcp" },
    builder_own_ai: { subject: f.ownerSubject, userId: f.ownerId, principalKind: "external_mcp", evidenceSurface: "external_mcp" },
    member_site: { subject: f.memberSubject, userId: f.memberId, principalKind: "community_app", evidenceSurface: "external_mcp" },
    guide_public: { subject: f.ownerSubject, userId: f.ownerId, principalKind: "community_agent", evidenceSurface: "community_concierge" },
  } as const;
  const views: Record<string, ["polynet_list" | "polynet_read", string]> = {
    members_self: ["polynet_list", `${base}/members/me/`],
    member_profile: ["polynet_read", `${base}/members/canonical-member.json`],
    member_timeline: ["polynet_read", `${base}/members/canonical-member/timeline.md`],
    presence: ["polynet_read", `${base}/presence.json`],
    memory_notes: ["polynet_list", `${base}/memory/`],
    builder_directory: ["polynet_list", `${base}/builder/`],
    builder_records: ["polynet_read", `${base}/builder/community.json`],
    pods: ["polynet_list", `${base}/pods/`],
  };
  const actions: Record<string, string> = {
    react: "community.interaction.react", lesson_done: "community.lesson.set_done", mark_read: "community.channel.mark_read",
    presence: "community.presence.heartbeat", personal_memory: "member.memory.remember", review_joins: "community.admission.approve",
    remove_posts: "community.interaction.remove", builder_change: "community.members.set_role",
  };
  const mismatches: string[] = [];
  for (const [expectedLens, caller] of Object.entries(callers)) {
    const run = (toolName: "polynet_list" | "polynet_read", path: string) => executePolynetCanonicalTool({
      ctx: executionContext(t.withIdentity({ subject: caller.subject })), authSubject: caller.subject, userId: caller.userId,
      principalKind: caller.principalKind, evidenceSurface: caller.evidenceSurface as any, mountedCommunityId: f.communityId, toolName, input: { path } });
    // The owner holds the moderator's permissions through their own AI and in
    // their private talk with the guide alike.
    const moderator = expectedLens === "builder_own_ai" || expectedLens === "builder_private";
    const lens = resolveLens({ principalKind: caller.principalKind, evidenceSurface: caller.evidenceSurface,
      authority: { canUseBuilderProjection: expectedLens.startsWith("builder"), canReviewJoinRequests: moderator, canModerateContent: moderator } });
    expect(lens.reviewsJoins && lens.moderatesPosts).toBe(moderator);
    expect(lens.name).toBe(expectedLens);
    for (const [view, [toolName, path]] of Object.entries(views)) {
      const result = await run(toolName, path);
      const allowed = lensReads(lens, view as LensView);
      if (result.ok !== allowed) mismatches.push(`${expectedLens} ${view}: table ${allowed}, executor ${result.ok} ${result.ok ? "" : (result as any).code}`);
    }
    const capabilities = await run("polynet_list", `${base}/capabilities/`);
    const listed = JSON.stringify(capabilities);
    for (const [action, operation] of Object.entries(actions)) {
      const allowed = lensCalls(lens, action as LensAction);
      if (listed.includes(`/capabilities/${operation}.json`) !== allowed) mismatches.push(`${expectedLens} ${action}: table ${allowed}, listed ${!allowed}`);
    }
  }
  expect(mismatches).toEqual([]);
});

// Pods as community facts (convex/communityPodFacts.ts): each lens sees the
// pods its access allows; the guide sees inside only the pod it works in.
test("pods: inside for people in it, builders and the guide working there; outside for a listed pod; nothing for a hidden one", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const nowMs = 1_760_000_000_000;
  const { climbersId, climbPostId, foundersPostId } = await t.run(async (ctx: any) => {
    const membership = await ctx.db.query("communityMemberships").withIndex("by_community_user", (q: any) => q.eq("communityId", f.communityId).eq("userId", f.memberId)).first();
    const room = (slug: string) => ctx.db.insert("communityChannels", { communityId: f.communityId, slug, name: slug, accessMode: "restricted",
      postingPolicy: "members", status: "active", position: 5, createdAt: nowMs, updatedAt: nowMs });
    const climbersId = await room("climbers");
    const foundersId = await room("founders");
    const scoutsId = await room("scouts");
    await ctx.db.insert("communityPods", { communityId: f.communityId, channelId: climbersId, purpose: "Train for outdoor season.", visibility: "listed", seats: 8, createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityPods", { communityId: f.communityId, channelId: foundersId, purpose: "Founders only.", visibility: "hidden", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityPods", { communityId: f.communityId, channelId: scoutsId, purpose: "Scout new crags.", visibility: "listed", seats: 4, whatYouGet: ["A weekly crag report"], createdAt: nowMs, updatedAt: nowMs });
    // The member is in climbers; the guide was added to climbers.
    await ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: climbersId, principalKey: `user:${f.memberId}`,
      membershipId: membership._id, membershipActivationSequence: Math.max(0, Math.floor(Number(membership.activationSequence ?? 0))),
      status: "active", reasons: ["host"], createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: climbersId, principalKey: "community_agent",
      status: "active", createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityInteractionRoots", { communityId: f.communityId, channelId: climbersId, actorType: "human", actorUserId: f.memberId,
      kind: "discussion", status: "live", visibilityScope: "community", contentSummary: "Fingerboard plan for week 3.", replyCount: 0,
      reactionSummary: [], idempotencyKey: "climb-1", createdAt: nowMs, updatedAt: nowMs });
    // The guide is seated in founders too, but works in one pod at a time.
    await ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: foundersId, principalKey: "community_agent",
      status: "active", createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityInteractionRoots", { communityId: f.communityId, channelId: foundersId, actorType: "human", actorUserId: f.ownerId,
      kind: "discussion", status: "live", visibilityScope: "community", contentSummary: "Founders-only numbers.", replyCount: 0,
      reactionSummary: [], idempotencyKey: "found-1", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityNotes", { scopeKey: `pod:${String(climbersId)}`, communityId: f.communityId, slug: "session-log", title: "Session log",
      bodyMd: "Log every session by Sunday.", source: "learned", authorKind: "guide", searchText: "session", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityMemoryIndex", { scopeKey: `pod:${String(climbersId)}`, communityId: f.communityId, bodyMd: "- [Session log](memory/session-log.md)", updatedAt: nowMs });
    // Each pod has a call with its own link; the community has an open event.
    const call = (title: string, podChannelId: any, url: string) => ctx.db.insert("communityEvents", { communityId: f.communityId, title,
      startsAt: Date.now() + 86_400_000, endsAt: Date.now() + 90_000_000, timezone: "UTC", status: "live", url, locationType: "online", visibility: "members",
      ...(podChannelId ? { podChannelId } : {}), createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs });
    await call("Open long run", null, "https://meet.example/open-run");
    await call("Climbers pod call", climbersId, "https://meet.example/climbers-link");
    await call("Founders pod call", foundersId, "https://meet.example/founders-link");
    const climbPostId = (await ctx.db.query("communityInteractionRoots").collect()).find((row: any) => row.idempotencyKey === "climb-1")._id;
    const foundersPostId = (await ctx.db.query("communityInteractionRoots").collect()).find((row: any) => row.idempotencyKey === "found-1")._id;
    return { climbersId, climbPostId, foundersPostId };
  });
  const base = "/communities/canonical-community";
  const as = (subject: string, userId: any, principalKind: any, evidenceSurface: any, podRoomId?: string) =>
    (toolName: "polynet_list" | "polynet_read", path: string) => executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })),
      authSubject: subject, userId, principalKind, evidenceSurface, mountedCommunityId: f.communityId, toolName, input: { path },
      ...(podRoomId ? { podRoomId } : {}) });
  const body = (result: any) => String(result?.value?.body ?? "");
  const listed = (result: any) => (result?.value?.entries ?? []).map((entry: any) => `${entry.path.split("/pods/")[1]}${entry.inside ? "+in" : ""}`);

  // A member: their pod inside, other listed pods outside, the hidden one not at all.
  const member = as(f.memberSubject, f.memberId, "community_agent_for_member", "member_agent_dock");
  expect(listed(await member("polynet_list", `${base}/pods/`)).sort()).toEqual(["climbers/+in", "scouts/"]);
  expect(body(await member("polynet_read", `${base}/pods/climbers/pod.md`))).toMatch(/In it \(1\)[\s\S]*Its room: channels\/climbers\//);
  const outside = body(await member("polynet_read", `${base}/pods/scouts/pod.md`));
  expect(outside).toContain("a pod you're not in");
  expect(outside).toContain("A weekly crag report");
  expect(outside).not.toContain("In it");
  expect(await member("polynet_read", `${base}/pods/founders/pod.md`)).toMatchObject({ ok: false });

  // A pod's room through the member's own AI: read and posted in by someone
  // inside it, marked; the hidden pod's room is not there for them at all.
  const ownAi = (toolName: any, input: Record<string, unknown>) => executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject: f.memberSubject })),
    authSubject: f.memberSubject, userId: f.memberId, principalKind: "external_mcp", evidenceSurface: "external_mcp", toolName, input });
  expect(await ownAi("polynet_list", { path: `${base}/channels/climbers/` })).toMatchObject({ ok: true });
  const inRoom = await ownAi("polynet_write", { path: `${base}/channels/climbers/`, mode: "create", content: { text: "Week 3 done: 4 sessions logged." }, idempotency_key: "pod-post" });
  expect(inRoom, JSON.stringify(inRoom)).toMatchObject({ ok: true });
  const podPost = (await t.run((ctx: any) => ctx.db.query("communityInteractionRoots").collect()) as any[]).find((row) => row.idempotencyKey?.includes("pod-post"));
  expect(podPost).toMatchObject({ viaAi: true, actorUserId: f.memberId });
  expect(String(podPost.channelId)).toBe(String(climbersId));
  expect(await ownAi("polynet_list", { path: `${base}/channels/founders/` })).toMatchObject({ ok: false });
  expect(await ownAi("polynet_write", { path: `${base}/channels/founders/`, mode: "create", content: { text: "Let me in to the founders room." }, idempotency_key: "pod-out" }))
    .toMatchObject({ ok: false });

  // Its memory, inside only.
  expect(body(await member("polynet_read", `${base}/pods/climbers/memory.md`))).toContain("Session log");
  expect(body(await member("polynet_read", `${base}/pods/climbers/memory/session-log.md`))).toContain("Log every session");
  expect(JSON.stringify(await member("polynet_list", `${base}/pods/climbers/memory/`))).toContain("/pods/climbers/memory/session-log.md");
  expect(await member("polynet_read", `${base}/pods/scouts/memory.md`)).toMatchObject({ ok: false });
  // Never the community's memory.
  expect(JSON.stringify(await member("polynet_list", `${base}/memory/`))).not.toContain("session-log");

  // A builder's own AI: every pod, inside.
  const builder = as(f.ownerSubject, f.ownerId, "external_mcp", "external_mcp");
  expect(listed(await builder("polynet_list", `${base}/pods/`)).sort()).toEqual(["climbers/+in", "founders/+in", "scouts/+in"]);

  // The guide in public: listed pods from outside; never inside one, never its room.
  const guide = as(f.ownerSubject, f.ownerId, "community_agent", "community_concierge");
  expect(listed(await guide("polynet_list", `${base}/pods/`)).sort()).toEqual(["climbers/", "scouts/"]);
  expect(body(await guide("polynet_read", `${base}/pods/climbers/pod.md`))).not.toContain("In it");
  expect(await guide("polynet_list", `${base}/channels/climbers/`)).toMatchObject({ ok: false });
  expect(await guide("polynet_read", `${base}/pods/climbers/memory.md`)).toMatchObject({ ok: false });

  // The guide working in the climbers pod: inside that pod and its room; no other pod.
  const working = as(f.ownerSubject, f.ownerId, "community_agent", "community_concierge", String(climbersId));
  expect(listed(await working("polynet_list", `${base}/pods/`)).sort()).toEqual(["climbers/+in", "scouts/"]);
  expect(body(await working("polynet_read", `${base}/pods/climbers/pod.md`))).toContain("Its room: channels/climbers/");
  expect(body(await working("polynet_read", `${base}/pods/climbers/memory.md`))).toContain("Session log");
  const room = await working("polynet_list", `${base}/channels/climbers/`);
  expect(room.ok, JSON.stringify(room)).toBe(true);
  expect(JSON.stringify(room)).toContain("Fingerboard plan");
  expect(await working("polynet_read", `${base}/pods/founders/pod.md`)).toMatchObject({ ok: false });
  // One post, and a search, inside the pod it works in; never the other pod's.
  const post = await working("polynet_read", `${base}/channels/climbers/interaction:root:${climbPostId}.md`);
  expect(post.ok, JSON.stringify(post)).toBe(true);
  expect(JSON.stringify(post)).toContain("Fingerboard plan");
  const searched = await executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject: f.ownerSubject })), authSubject: f.ownerSubject,
    userId: f.ownerId, principalKind: "community_agent", evidenceSurface: "community_concierge", mountedCommunityId: f.communityId,
    toolName: "polynet_search", input: { path: `${base}/channels/climbers/`, query: "fingerboard" }, podRoomId: String(climbersId) });
  expect(searched.ok, JSON.stringify(searched)).toBe(true);
  expect(JSON.stringify(searched)).toContain("Fingerboard plan");
  expect(await working("polynet_read", `${base}/channels/founders/interaction:root:${foundersPostId}.md`)).toMatchObject({ ok: false });
  const otherRoom = await working("polynet_list", `${base}/channels/founders/`);
  expect(otherRoom.ok).toBe(false);
  expect(JSON.stringify(otherRoom)).not.toContain("Founders-only");
  // A pod's calls (title, time, link): the guide tagged in an open channel
  // sees none of them, whoever tagged it, in events/, one event, or
  // community.md. Working in a pod it sees that pod's calls only.
  const calls = async (reader: ReturnType<typeof as>) => {
    const list = await reader("polynet_list", `${base}/events/`);
    expect(list.ok, JSON.stringify(list)).toBe(true);
    const each = await Promise.all(((list as any).value.entries ?? []).map((entry: any) => reader("polynet_read", entry.path)));
    return JSON.stringify([list, each, await reader("polynet_read", `${base}/community.md`)]);
  };
  for (const tagged of [guide, as(f.memberSubject, f.memberId, "community_agent", "community_concierge")]) {
    const seen = await calls(tagged);
    expect(seen).toContain("Open long run");
    expect(seen).not.toMatch(/pod call|climbers-link|founders-link/);
  }
  const inPod = await calls(working);
  expect(inPod).toContain("Climbers pod call");
  expect(inPod).toContain("climbers-link");
  expect(inPod).not.toMatch(/Founders pod call|founders-link/);
  // A pod call's own address is closed to the channel guide too.
  const podCallPath = ((await working("polynet_list", `${base}/events/`)) as any).value.entries.find((entry: any) => JSON.stringify(entry).includes("Climbers pod call")).path;
  expect(await guide("polynet_read", podCallPath)).toMatchObject({ ok: false });
  // People keep what they had: a member their own pod's calls, a host every pod's.
  const memberCalls = await calls(member);
  expect(memberCalls).toContain("climbers-link");
  expect(memberCalls).not.toContain("founders-link");
  expect(await calls(builder)).toContain("founders-link");

  // A pod scope is the server's to set: anyone else's call ignores it.
  const memberClaimingPod = as(f.memberSubject, f.memberId, "external_mcp", "external_mcp", "anything");
  expect(listed(await memberClaimingPod("polynet_list", `${base}/pods/`)).sort()).toEqual(["climbers/+in", "scouts/"]);
});

// brief.md (convex/communityBriefs.ts readPlaceBrief): what's happening in a
// place, for everyone who can enter it.
test("brief.md: the community's for everyone in it; a pod's inside only; a removed post, an old brief and AI off show none", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const nowMs = Date.now();
  const made = await t.run(async (ctx: any) => {
    // Funded: the owner is the platform operator, so the guide is on.
    const operator = await ctx.db.insert("operatorRoles", { userId: f.ownerId, role: "owner", active: true, createdAt: nowMs, updatedAt: nowMs });
    const membership = await ctx.db.query("communityMemberships").withIndex("by_community_user", (q: any) => q.eq("communityId", f.communityId).eq("userId", f.memberId)).first();
    const open = await ctx.db.query("communityChannels").withIndex("by_community_access_status_position", (q: any) => q.eq("communityId", f.communityId).eq("accessMode", "all_members").eq("status", "active")).first();
    const room = (slug: string) => ctx.db.insert("communityChannels", { communityId: f.communityId, slug, name: slug, accessMode: "restricted",
      postingPolicy: "members", status: "active", position: 5, createdAt: nowMs, updatedAt: nowMs });
    const climbersId = await room("climbers");
    const scoutsId = await room("scouts");
    await ctx.db.insert("communityPods", { communityId: f.communityId, channelId: climbersId, purpose: "Train.", visibility: "listed", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityPods", { communityId: f.communityId, channelId: scoutsId, purpose: "Scout.", visibility: "listed", createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: climbersId, principalKey: `user:${f.memberId}`,
      membershipId: membership._id, membershipActivationSequence: Math.max(0, Math.floor(Number(membership.activationSequence ?? 0))),
      status: "active", reasons: ["host"], createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs });
    const post = (channelId: any, text: string, key: string) => ctx.db.insert("communityInteractionRoots", { communityId: f.communityId, channelId,
      actorType: "human", actorUserId: f.memberId, kind: "discussion", status: "live", visibilityScope: "community", contentSummary: text,
      replyCount: 0, reactionSummary: [], idempotencyKey: key, createdAt: nowMs, updatedAt: nowMs });
    const meet = await post(open._id, "Saturday meet at the north wall.", "brief-meet");
    const chalk = await post(open._id, "Chalk is restocked.", "brief-chalk");
    const plan = await post(climbersId, "Fingerboard plan for week 3.", "brief-plan");
    const briefId = await ctx.db.insert("communityBriefs", { communityId: f.communityId, scopeKey: `community:${String(f.communityId)}`,
      summary: "People are getting ready for Saturday's meet at the north wall, and chalk is back.", refs: [`post:${meet}`, `post:${chalk}`],
      windowEnd: nowMs, createdAt: nowMs, updatedAt: nowMs });
    await ctx.db.insert("communityBriefs", { communityId: f.communityId, scopeKey: `pod:${String(climbersId)}`,
      summary: "Week 3 is fingerboard work.", refs: [`post:${plan}`],
      windowEnd: nowMs, createdAt: nowMs, updatedAt: nowMs });
    return { operator, openName: String(open.name), climbersId, scoutsId, chalk, briefId };
  });
  const base = "/communities/canonical-community";
  const as = (subject: string, userId: any, principalKind: any, evidenceSurface: any, podRoomId?: string) =>
    (toolName: "polynet_list" | "polynet_read", path: string) => executePolynetCanonicalTool({ ctx: executionContext(t.withIdentity({ subject })),
      authSubject: subject, userId, principalKind, evidenceSurface, mountedCommunityId: f.communityId, toolName, input: { path },
      ...(podRoomId ? { podRoomId } : {}) });
  const body = (result: any) => String(result?.value?.body ?? "");
  const member = as(f.memberSubject, f.memberId, "community_agent_for_member", "member_agent_dock");
  const guide = as(f.ownerSubject, f.ownerId, "community_agent", "community_concierge");

  // The community's brief: listed at the root, read by a member and by the guide in public.
  expect(JSON.stringify(await member("polynet_list", `${base}/`))).toContain("/brief.md");
  const read = body(await member("polynet_read", `${base}/brief.md`));
  expect(read).toContain("People are getting ready for Saturday's meet");
  expect(read).toContain(`recent posts in #${made.openName}`);
  expect(body(await guide("polynet_read", `${base}/brief.md`))).toContain("Saturday's meet");

  // A pod's brief: inside only. Never from outside, and never for the guide in public.
  expect(JSON.stringify(await member("polynet_list", `${base}/pods/climbers/`))).toContain("/pods/climbers/brief.md");
  expect(body(await member("polynet_read", `${base}/pods/climbers/brief.md`))).toContain("Week 3 is fingerboard work.");
  expect(await member("polynet_read", `${base}/pods/scouts/brief.md`)).toMatchObject({ ok: false });
  expect(await guide("polynet_read", `${base}/pods/climbers/brief.md`)).toMatchObject({ ok: false });
  const working = as(f.ownerSubject, f.ownerId, "community_agent", "community_concierge", String(made.climbersId));
  await t.run((ctx: any) => ctx.db.insert("communityChannelParticipants", { communityId: f.communityId, channelId: made.climbersId, principalKey: "community_agent",
    status: "active", createdByUserId: f.ownerId, createdAt: nowMs, updatedAt: nowMs }));
  expect(body(await working("polynet_read", `${base}/pods/climbers/brief.md`))).toContain("Week 3 is fingerboard work.");
  // The community's brief never holds the pod's.
  expect(read).not.toContain("fingerboard");

  // A post it drew on is taken down: the summary spoke for it, so the brief goes.
  await t.run((ctx: any) => ctx.db.patch(made.chalk, { status: "hidden" }));
  expect(body(await member("polynet_read", `${base}/brief.md`))).toContain("No brief yet.");
  await t.run((ctx: any) => ctx.db.patch(made.chalk, { status: "live" }));

  // Still visible after 4 quiet days; expires after 14 days without a rewrite.
  await t.run((ctx: any) => ctx.db.patch(made.briefId, { updatedAt: nowMs - 4 * 24 * 60 * 60_000 }));
  expect(body(await member("polynet_read", `${base}/brief.md`))).toContain("Saturday's meet");
  await t.run((ctx: any) => ctx.db.patch(made.briefId, { updatedAt: nowMs - 15 * 24 * 60 * 60_000 }));
  expect(body(await member("polynet_read", `${base}/brief.md`))).toContain("No brief yet.");
  await t.run((ctx: any) => ctx.db.patch(made.briefId, { updatedAt: nowMs }));
  expect(body(await member("polynet_read", `${base}/brief.md`))).toContain("Saturday's meet");

  // The panels read the same brief (getPlaceBrief): a member sees the
  // community's; a pod's is for the people inside.
  const asMember = t.withIdentity({ subject: f.memberSubject });
  expect(await asMember.query(api.communityBriefs.getPlaceBrief, { communityId: f.communityId }))
    .toEqual({ brief: expect.objectContaining({ summary: "People are getting ready for Saturday's meet at the north wall, and chalk is back." }) });
  expect(await asMember.query(api.communityBriefs.getPlaceBrief, { communityId: f.communityId, podChannelId: made.climbersId }))
    .toMatchObject({ brief: { summary: "Week 3 is fingerboard work." } });
  await expect(asMember.query(api.communityBriefs.getPlaceBrief, { communityId: f.communityId, podChannelId: made.scoutsId })).rejects.toThrow("community_pod_not_found");

  // The guide off (nobody pays for it): no brief.
  await t.run((ctx: any) => ctx.db.delete(made.operator));
  expect(body(await member("polynet_read", `${base}/brief.md`))).toContain("No brief yet.");
});

test("members/ says when each person joined and lists newest first on ask; search takes a name for author and says where to go when it can't search", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet-staging.vercel.app");
  const t = convexTest(schema, modules);
  const f = await createFixture(t);
  const joined = { "priya-shah": 1_760_000_100_000, "priya-nair": 1_760_000_200_000, "sam-lee": 1_760_000_300_000 } as const;
  await t.run(async (ctx) => {
    for (const [handle, at] of Object.entries(joined)) {
      const name = handle.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join(" ");
      const userId = await ctx.db.insert("users", { authSubject: `${handle}-subject`, displayName: name, handle, normalizedHandle: handle, createdAt: at, updatedAt: at });
      await ctx.db.insert("userProfileDetails", { userId, displayName: name, createdAt: at, updatedAt: at });
      await ctx.db.insert("communityMemberships", { communityId: f.communityId, userId, role: "member", accessSource: "free_grant", state: "active",
        activationSequence: 1, activatedAt: at, createdAt: at, updatedAt: at });
    }
  });
  const execute = (toolName: "polynet_list" | "polynet_search", input: Record<string, unknown>) => executePolynetCanonicalTool({
    ctx: executionContext(t.withIdentity({ subject: f.memberSubject })), authSubject: f.memberSubject, userId: f.memberId,
    principalKind: "community_agent_for_member", evidenceSurface: "member_agent_dock", toolName, input });
  const people = (value: any) => (value.entries as any[]).filter((entry) => entry.handle).map((entry) => [entry.handle, entry.joined_at]);
  const iso = (ms: number) => new Date(ms).toISOString();

  const oldest = await execute("polynet_list", { path: "/communities/canonical-community/members/" });
  if (!oldest.ok) throw new Error(JSON.stringify(oldest));
  expect(people(oldest.value)).toEqual([["canonical-owner", iso(1_760_000_000_000)], ["canonical-member", iso(1_760_000_000_000)],
    ["priya-shah", iso(joined["priya-shah"])], ["priya-nair", iso(joined["priya-nair"])], ["sam-lee", iso(joined["sam-lee"])]]);
  const newest = await execute("polynet_list", { path: "/communities/canonical-community/members/", sort: "newest" });
  if (!newest.ok) throw new Error(JSON.stringify(newest));
  expect(people(newest.value).map(([handle]) => handle)).toEqual(["sam-lee", "priya-nair", "priya-shah", "canonical-member", "canonical-owner"]);

  // A first name or a full name, any case, when only one member has it.
  const search = (author: string) => execute("polynet_search", { path: "/communities/canonical-community/channels/", query: "marker", author });
  for (const author of ["sam", "Sam Lee", "SAM", "sam-lee"]) expect(await search(author), author).toMatchObject({ ok: true });
  expect(await search("priya")).toMatchObject({ ok: false, code: "invalid_tool_args",
    message: expect.stringMatching(/priya-shah, priya-nair|priya-nair, priya-shah/) });
  expect(await search("Priya Shah")).toMatchObject({ ok: true });
  expect(await search("nobody")).toMatchObject({ ok: false, code: "invalid_tool_args", message: expect.stringContaining('No member has the handle "nobody"') });

  // A folder search can't serve says to list it, and where search does work.
  expect(await execute("polynet_search", { path: "/communities/canonical-community/members/", query: "joined" })).toMatchObject({ ok: false, code: "semantic_not_found",
    message: expect.stringContaining("List it instead: polynet_list /communities/canonical-community/members/.") });
  expect(await execute("polynet_search", { path: "/communities/canonical-community/members/", query: "joined" })).toMatchObject({
    message: expect.stringContaining("/communities/canonical-community/channels/") });
});
