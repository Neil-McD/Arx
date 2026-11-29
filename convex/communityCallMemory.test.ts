/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import {
  formatCallRecapChannelPost,
  normalizeCallReplayUrl,
  normalizeCallTranscript,
  parseCallMemoryExtraction,
} from "../shared/communityCallMemory";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { parseMemoryEvidenceRef } from "../shared/communityMemory";
import { communityScopeKey, notesByUpdated, podScopeKey } from "./communityNotesStore";
import { buildSnapshot } from "./communityFounderBrief";

const modules = import.meta.glob([
  "./communityCallMemory.ts",
  "./communityEvents.ts",
  "./communityMemory.ts",
  "./communityNotesStore.ts",
  "./communityFounderBrief.ts",
  "./communityChiefOfStaff.ts",
  "./founderInference.ts",
  "./threads.ts",
  "./communityInteractions.ts",
  "./_generated/**/*.*s",
]);

const NOW = Date.parse("2026-11-29T18:00:00Z");
const CALL_TIME = NOW - 2 * 60 * 60 * 1000;
const SAMPLE_TRANSCRIPT = `
WEBVTT

1
00:00:01.000 --> 00:00:05.000
<v Neil>Welcome everyone to the weekly builder call. Today we decided to ship Call Memory first.

2
00:00:06.000 --> 00:00:12.000
<v Maya>Quick question: will pod call recaps stay completely separate from open channels?

3
00:00:13.000 --> 00:00:19.000
<v Neil>Yes, pod calls stay strictly locked inside each pod and never leak into open channels.
`;

async function makeFixture(options?: { tier?: "free" | "guide" | "chief_of_staff" }) {
  const tier = options?.tier ?? "chief_of_staff";
  const t = convexTest(schema, modules);
  const ids = await t.run(async ({ db }) => {
    const insertReadyUser = async (authSubject: string, displayName: string, handle: string) => {
      const id = await db.insert("users", {
        authSubject,
        displayName,
        handle,
        normalizedHandle: handle,
        email: `${handle}@example.com`,
        emailVerifiedAt: NOW - 10_000_000,
        createdAt: NOW - 10_000_000,
        updatedAt: NOW,
      });
      await db.insert("userProfileDetails", {
        userId: id,
        displayName,
        avatarUrl: `https://example.com/${handle}.png`,
        createdAt: NOW - 10_000_000,
        updatedAt: NOW,
      });
      for (const doc of PLATFORM_LEGAL_DOCUMENTS) {
        await db.insert("legalAcceptances", {
          userId: id,
          documentKey: doc.key,
          documentVersion: doc.version,
          acceptedAt: NOW - 10_000_000,
          source: "test",
          createdAt: NOW - 10_000_000,
        });
      }
      return id;
    };

    const ownerId = await insertReadyUser("callmem-owner", "Neil", "neil");
    const memberId = await insertReadyUser("callmem-member", "Maya", "maya");
    const podHostId = await insertReadyUser("callmem-pod-host", "Sam", "sam");

    const communityId = await db.insert("communities", {
      ownerId,
      slug: "callmem-co",
      name: "Builders",
      visibility: "unlisted",
      entryPolicy: "open",
      inferenceFundingPolicy: "managed_required",
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

    const ownerMembershipId = await db.insert("communityMemberships", {
      communityId,
      userId: ownerId,
      role: "admin",
      state: "active",
      activationSequence: 1,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    } as any);
    const memberMembershipId = await db.insert("communityMemberships", {
      communityId,
      userId: memberId,
      role: "member",
      state: "active",
      activationSequence: 1,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    } as any);
    const podHostMembershipId = await db.insert("communityMemberships", {
      communityId,
      userId: podHostId,
      role: "member",
      state: "active",
      activationSequence: 1,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    } as any);

    if (tier === "chief_of_staff") {
      await db.insert("operatorRoles", {
        userId: ownerId,
        role: "owner",
        active: true,
        createdAt: NOW - 10_000_000,
        updatedAt: NOW,
      });
    } else if (tier === "guide") {
      await db.insert("founderSubscriptions", {
        ownerUserId: ownerId,
        communityId,
        planTier: "guide",
        status: "active",
        provider: "stripe",
        providerCustomerId: "cus_guide",
        providerSubscriptionId: "sub_guide",
        providerPriceId: "price_guide",
        currentPeriodStartAt: NOW - 86_400_000,
        currentPeriodEndAt: NOW + 29 * 86_400_000,
        cancelAtPeriodEnd: false,
        lastProviderEventCreatedAt: NOW - 86_400_000,
        createdAt: NOW - 86_400_000,
        updatedAt: NOW,
      });
    }

    const openChannelId = await db.insert("communityChannels", {
      communityId,
      systemRole: "general",
      slug: "general",
      name: "General",
      normalizedName: "general",
      accessMode: "all_members",
      postingPolicy: "members",
      replyPolicy: "members",
      status: "active",
      position: 0,
      createdByUserId: ownerId,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

    const podChannelId = await db.insert("communityChannels", {
      communityId,
      slug: "founders-pod",
      name: "Founders Pod",
      normalizedName: "founders pod",
      accessMode: "restricted",
      postingPolicy: "members",
      replyPolicy: "members",
      status: "active",
      position: 1,
      createdByUserId: ownerId,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

    await db.insert("communityPods", {
      communityId,
      channelId: podChannelId,
      purpose: "Weekly founder accountability",
      visibility: "listed",
      hostUserIds: [podHostId],
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

    await db.insert("communityChannelParticipants", {
      communityId,
      channelId: podChannelId,
      principalKey: `user:${String(podHostId)}`,
      membershipId: podHostMembershipId,
      membershipActivationSequence: 1,
      status: "active",
      createdByUserId: ownerId,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

    const openEventId = await db.insert("communityEvents", {
      communityId,
      createdByUserId: ownerId,
      title: "Weekly Builder Call",
      startsAt: CALL_TIME,
      endsAt: CALL_TIME + 3_600_000,
      timezone: "UTC",
      locationType: "online",
      visibility: "members",
      status: "live",
      createdAt: NOW - 1_000_000,
      updatedAt: NOW - 1_000_000,
    } as any);

    const podEventId = await db.insert("communityEvents", {
      communityId,
      createdByUserId: podHostId,
      podChannelId,
      title: "Founders Pod Sync",
      startsAt: CALL_TIME,
      endsAt: CALL_TIME + 3_600_000,
      timezone: "UTC",
      locationType: "online",
      visibility: "members",
      status: "live",
      createdAt: NOW - 1_000_000,
      updatedAt: NOW - 1_000_000,
    } as any);

    return {
      ownerId,
      memberId,
      podHostId,
      ownerMembershipId,
      memberMembershipId,
      podHostMembershipId,
      communityId,
      openChannelId,
      podChannelId,
      openEventId,
      podEventId,
    };
  });

  const asOwner = t.withIdentity({ subject: "callmem-owner" });
  const asMember = t.withIdentity({ subject: "callmem-member" });
  const asPodHost = t.withIdentity({ subject: "callmem-pod-host" });
  return { t, ids, asOwner, asMember, asPodHost };
}

describe("Call Memory pure helpers", () => {
  test("normalizes WebVTT and SRT transcripts cleanly", () => {
    const cleaned = normalizeCallTranscript(SAMPLE_TRANSCRIPT);
    expect(cleaned).not.toContain("WEBVTT");
    expect(cleaned).not.toContain("-->");
    expect(cleaned).toContain("Neil: Welcome everyone to the weekly builder call.");
    expect(cleaned).toContain("Maya: Quick question:");
  });

  test("validates https-only replay URLs", () => {
    expect(normalizeCallReplayUrl("")).toEqual({ ok: true, url: null });
    expect(normalizeCallReplayUrl("https://zoom.us/rec/share/123")).toEqual({
      ok: true,
      url: "https://zoom.us/rec/share/123",
    });
    expect(normalizeCallReplayUrl("http://insecure.example.com/rec")).toEqual({
      ok: false,
      error: "invalid_replay_url",
    });
    expect(normalizeCallReplayUrl("javascript:alert(1)")).toEqual({
      ok: false,
      error: "invalid_replay_url",
    });
  });

  test("parses structured extraction and call evidence refs", () => {
    const parsed = parseCallMemoryExtraction(
      JSON.stringify({
        summary_md: "Reviewed the launch plan and locked scope.",
        takeaways: ["Ship Slice 1 first", "Ship Slice 1 first", "Keep pods strictly isolated"],
        decisions: ["Use host transcript drop-in"],
        action_items: ["Neil to test on staging"],
        open_questions: ["When to add automatic Zoom import?"],
        notes: [
          {
            title: "Pod privacy guarantee",
            body: "Pod call recaps and notes stay strictly locked inside that pod.",
            subject: "Privacy",
          },
        ],
      }),
    );
    expect(parsed?.takeaways).toEqual(["Ship Slice 1 first", "Keep pods strictly isolated"]);
    expect(parsed?.notes).toHaveLength(1);
    expect(parseMemoryEvidenceRef("call:abc123")).toEqual({
      kind: "call",
      id: "abc123",
      raw: "call:abc123",
    });
  });
});

describe("Call Memory end-to-end authority, privacy, and knowledge wiring", () => {
  test("fails closed without consent, on Free/Guide tiers, and on invalid replay URLs", async () => {
    const cos = await makeFixture({ tier: "chief_of_staff" });
    await expect(
      cos.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
        authSubject: "callmem-owner",
        communityId: cos.ids.communityId,
        eventId: String(cos.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        transcriptText: SAMPLE_TRANSCRIPT,
        consentConfirmed: false,
      }),
    ).rejects.toThrow("call_consent_required");

    await expect(
      cos.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
        authSubject: "callmem-owner",
        communityId: cos.ids.communityId,
        eventId: String(cos.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        transcriptText: SAMPLE_TRANSCRIPT,
        replayUrl: "http://example.com/rec",
        consentConfirmed: true,
      }),
    ).rejects.toThrow("invalid_replay_url");

    await expect(
      cos.asMember.mutation(api.communityCallMemory.saveEventCallMemory, {
        authSubject: "callmem-member",
        communityId: cos.ids.communityId,
        eventId: String(cos.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        transcriptText: SAMPLE_TRANSCRIPT,
        consentConfirmed: true,
      }),
    ).rejects.toThrow();

    const guide = await makeFixture({ tier: "guide" });
    await expect(
      guide.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
        authSubject: "callmem-owner",
        communityId: guide.ids.communityId,
        eventId: String(guide.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        transcriptText: SAMPLE_TRANSCRIPT,
        consentConfirmed: true,
      }),
    ).rejects.toThrow("chief_of_staff_required");

    const free = await makeFixture({ tier: "free" });
    await expect(
      free.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
        authSubject: "callmem-owner",
        communityId: free.ids.communityId,
        eventId: String(free.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        transcriptText: SAMPLE_TRANSCRIPT,
        consentConfirmed: true,
      }),
    ).rejects.toThrow("chief_of_staff_required");
  });

  test("open call memory hides raw transcript from members, writes cited notes without overwriting builder notes, feeds Guide/MCP and Morning Brief, and cleans up on delete", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });

    // Seed an existing builder-authored note with the same title so we verify it is never overwritten.
    await f.t.run(async ({ db }) => {
      await db.insert("communityNotes", {
        communityId: f.ids.communityId,
        scopeKey: communityScopeKey(f.ids.communityId),
        slug: "shipping-cadence",
        title: "Shipping cadence",
        bodyMd: "Builder canonical shipping rule.",
        source: "founder",
        authorKind: "builder",
        searchText: "shipping cadence builder canonical",
        createdAt: NOW - 5_000,
        updatedAt: NOW - 5_000,
      } as any);
    });

    const saved = await f.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      transcriptText: SAMPLE_TRANSCRIPT,
      replayUrl: "https://zoom.us/rec/share/builder-call",
      consentConfirmed: true,
    });
    expect(saved.status).toBe("processing");
    expect(saved.transcript_text).toContain("Neil: Welcome everyone");

    // Commit processed extraction result directly.
    await f.t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId: saved.id as any,
      expectedUpdatedAt: saved.updated_at,
      summaryMd: "Aligned on shipping Call Memory first with strict pod privacy.",
      takeaways: ["Host drop-in works across every call tool."],
      decisions: ["Pod calls stay isolated inside each pod."],
      actionItems: ["Verify staging recap flow."],
      openQuestions: ["Should we add Granola import in Slice 2?"],
      notes: [
        {
          title: "Shipping cadence",
          body: "Attempt to overwrite builder note — must be ignored.",
        },
        {
          title: "Call privacy rules",
          body: "Pod call recaps stay strictly locked inside their own pod.",
          subject: "Privacy",
        },
      ],
      nowMs: NOW,
    });

    // Regular member sees the clean recap and NEVER sees transcript_text even if requested.
    const memberView = await f.asMember.query(api.communityCallMemory.getEventCallMemory, {
      authSubject: "callmem-member",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      includeHostTranscript: true,
    });
    expect(memberView.can_manage).toBe(false);
    expect(memberView.memory?.status).toBe("ready");
    expect(memberView.memory?.summary_md).toContain("Aligned on shipping Call Memory");
    expect("transcript_text" in (memberView.memory ?? {})).toBe(false);

    // Owner gets transcript_text when requesting host view.
    const ownerView = await f.asOwner.query(api.communityCallMemory.getEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      includeHostTranscript: true,
    });
    expect(ownerView.can_manage).toBe(true);
    expect((ownerView.memory as any).transcript_text).toContain("Welcome everyone");

    // Living notes: builder note untouched; new guide note cites call:<id>.
    const scopeNotes = await f.t.run(async (ctx) =>
      await notesByUpdated(ctx, communityScopeKey(f.ids.communityId)).collect(),
    );
    const builderNote = scopeNotes.find((n: any) => n.slug === "shipping-cadence");
    const callNote = scopeNotes.find((n: any) => n.slug === "call-privacy-rules");
    expect(builderNote?.bodyMd).toBe("Builder canonical shipping rule.");
    expect(callNote?.authorKind).toBe("guide");
    expect(callNote?.evidenceRefs).toEqual([`call:${saved.id}`]);

    // listNoteSources resolves the call citation cleanly.
    const sources = await f.asOwner.query(api.communityMemory.listNoteSources, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      slug: "call-privacy-rules",
    });
    expect(sources.sources).toHaveLength(1);
    expect(sources.sources[0]).toMatchObject({
      ref: `call:${saved.id}`,
      kind: "call",
      available: true,
      channel_name: "Weekly Builder Call",
    });

    // Guide / MCP semantic event reader includes call_recap (without raw transcript).
    const semanticEvent = await f.t.query(
      internal.communityEvents.readCommunityEventForSemanticRepositoryInternal,
      {
        userId: f.ids.memberId,
        communityId: f.ids.communityId,
        eventId: String(f.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
      },
    );
    expect((semanticEvent as any).call_recap?.summary_md).toContain("Aligned on shipping Call Memory");
    expect("transcript_text" in ((semanticEvent as any).call_recap ?? {})).toBe(false);

    // Morning Brief snapshot picks up open-community call recaps.
    const snapshot = await f.t.run(async (ctx) => {
      const community = await ctx.db.get(f.ids.communityId);
      return await buildSnapshot(ctx, community, NOW - 24 * 60 * 60 * 1000, NOW + 1_000, {
        includeFounderOnly: true,
        includeChiefOfStaff: true,
      });
    });
    expect(snapshot.recentCallRecaps).toHaveLength(1);
    expect(snapshot.recentCallRecaps?.[0]?.title).toBe("Weekly Builder Call");
    expect(snapshot.recentCallRecaps?.[0]?.openQuestions).toContain(
      "Should we add Granola import in Slice 2?",
    );

    // Deleting the call memory removes guide-only call notes while preserving builder notes.
    const deleted = await f.asOwner.mutation(api.communityCallMemory.deleteEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
    });
    expect(deleted).toEqual({ deleted: true, removedNotes: 1 });

    const remainingNotes = await f.t.run(async (ctx) =>
      await notesByUpdated(ctx, communityScopeKey(f.ids.communityId)).collect(),
    );
    expect(remainingNotes.map((n: any) => n.slug)).toEqual(["shipping-cadence"]);
  });

  test("pod call memory stays strictly locked inside that pod and never leaks to non-members or Morning Brief", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });

    // Pod host (not a community admin) can save call memory for their own pod call.
    const saved = await f.asPodHost.mutation(api.communityCallMemory.saveEventCallMemory, {
      authSubject: "callmem-pod-host",
      communityId: f.ids.communityId,
      eventId: String(f.ids.podEventId),
      occurrenceStartsAt: CALL_TIME,
      transcriptText: SAMPLE_TRANSCRIPT,
      consentConfirmed: true,
    });

    await f.t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId: saved.id as any,
      expectedUpdatedAt: saved.updated_at,
      summaryMd: "Secret pod strategy recap.",
      takeaways: ["Pod-only milestone plan."],
      decisions: ["Keep pod launch private."],
      actionItems: [],
      openQuestions: ["Confidential pod question?"],
      notes: [
        {
          title: "Pod secret playbook",
          body: "Only visible to people inside Founders Pod.",
        },
      ],
      nowMs: NOW,
    });

    // Non-pod member cannot read pod call memory or semantic event.
    await expect(
      f.asMember.query(api.communityCallMemory.getEventCallMemory, {
        authSubject: "callmem-member",
        communityId: f.ids.communityId,
        eventId: String(f.ids.podEventId),
        occurrenceStartsAt: CALL_TIME,
      }),
    ).rejects.toThrow("community_event_not_found");

    await expect(
      f.t.query(internal.communityEvents.readCommunityEventForSemanticRepositoryInternal, {
        userId: f.ids.memberId,
        communityId: f.ids.communityId,
        eventId: String(f.ids.podEventId),
        occurrenceStartsAt: CALL_TIME,
      }),
    ).rejects.toThrow("community_event_not_found");

    // Pod note lives strictly in pod:<podChannelId>, never in community:<communityId>.
    const [communityNotes, podNotes] = await f.t.run(async (ctx) =>
      await Promise.all([
        notesByUpdated(ctx, communityScopeKey(f.ids.communityId)).collect(),
        notesByUpdated(ctx, podScopeKey(f.ids.podChannelId)).collect(),
      ]),
    );
    expect(communityNotes).toHaveLength(0);
    expect(podNotes).toHaveLength(1);
    expect(podNotes[0]?.slug).toBe("pod-secret-playbook");

    // Pod call recap NEVER leaks into the community-wide Morning Brief snapshot.
    const snapshot = await f.t.run(async (ctx) => {
      const community = await ctx.db.get(f.ids.communityId);
      return await buildSnapshot(ctx, community, NOW - 24 * 60 * 60 * 1000, NOW + 1_000, {
        includeFounderOnly: true,
        includeChiefOfStaff: true,
      });
    });
    expect(snapshot.recentCallRecaps ?? []).toEqual([]);
  });

  test("failed extraction never publishes raw transcript text to members, MCP, or Morning Brief", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });
    const secretLine = "HOST_ONLY_SECRET_TRANSCRIPT_PHRASE_9911";
    const saved = await f.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      transcriptText: `${SAMPLE_TRANSCRIPT}\nNeil: ${secretLine}`,
      consentConfirmed: true,
    });

    // Simulate funding becoming unavailable before extraction runs.
    await f.t.run(async ({ db }) => {
      const grants = await db.query("operatorRoles").collect();
      for (const grant of grants) {
        await db.patch(grant._id, { active: false });
      }
    });

    const outcome = await f.t.action(internal.communityCallMemory.processCallMemoryInternal, {
      callMemoryId: saved.id as any,
      expectedUpdatedAt: saved.updated_at,
    });
    expect(outcome).toEqual({ ok: false, reason: "funding_unavailable" });

    // Regular member sees nothing — never raw transcript text or failed status.
    const memberView = await f.asMember.query(api.communityCallMemory.getEventCallMemory, {
      authSubject: "callmem-member",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      includeHostTranscript: true,
    });
    expect(memberView.memory).toBeNull();

    // Guide / MCP event reader omits call_recap entirely when extraction failed.
    const semanticEvent = await f.t.query(
      internal.communityEvents.readCommunityEventForSemanticRepositoryInternal,
      {
        userId: f.ids.memberId,
        communityId: f.ids.communityId,
        eventId: String(f.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
      },
    );
    expect((semanticEvent as any).call_recap).toBeUndefined();

    // Morning Brief omits failed call memories.
    const snapshot = await f.t.run(async (ctx) => {
      const community = await ctx.db.get(f.ids.communityId);
      return await buildSnapshot(ctx, community, NOW - 24 * 60 * 60 * 1000, NOW + 1_000, {
        includeFounderOnly: true,
        includeChiefOfStaff: true,
      });
    });
    expect(snapshot.recentCallRecaps ?? []).toEqual([]);

    // Host sees the plain-English failure reason (no transcript leak) and retains their transcript to retry.
    const hostSummaryView = await f.asOwner.query(api.communityCallMemory.getEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      includeHostTranscript: false,
    });
    expect(hostSummaryView.memory?.status).toBe("failed");
    expect(hostSummaryView.memory?.summary_md).toBe("");
    expect(hostSummaryView.memory?.error_message).toContain("AI credits");
    expect(hostSummaryView.memory?.error_message).not.toContain(secretLine);

    const hostFullView = await f.asOwner.query(api.communityCallMemory.getEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      includeHostTranscript: true,
    });
    expect((hostFullView.memory as any).transcript_text).toContain(secretLine);
  });

  test("autonomous post-call loop: formats channel post, surfaces ended call + approval card on Home, posts idempotently to #general, and keeps pod calls isolated", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });

    // Pure formatter builds a crisp Markdown recap and strips non-https replay URLs.
    const formatted = formatCallRecapChannelPost({
      title: "Weekly Builder Call",
      summaryMd: "Aligned on shipping the autonomous post-call loop.",
      takeaways: ["Hosts drop transcripts once from Home."],
      decisions: ["Pod calls post only inside their pod."],
      actionItems: ["Ship Level 1."],
      openQuestions: [],
      replayUrl: "https://zoom.us/rec/share/ok",
    });
    expect(formatted).toContain("**Recap: Weekly Builder Call**");
    expect(formatted).toContain("**Decisions**");
    expect(formatted).not.toContain("**Open questions**");
    expect(formatted).toContain("[Watch replay](https://zoom.us/rec/share/ok)");

    // Regular member never sees Home call inbox items.
    const memberInbox = await f.asMember.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-member",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(memberInbox).toEqual({ ended_calls: [], recap_drafts: [] });

    // Owner sees the ended open-community call in Home's "Needs you", NEVER the ended pod call.
    const initialInbox = await f.asOwner.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(initialInbox.ended_calls).toHaveLength(1);
    expect(initialInbox.ended_calls[0]?.event_id).toBe(String(f.ids.openEventId));
    expect(initialInbox.recap_drafts).toEqual([]);

    // Save open-call memory: while still processing, it stays in ended_calls so Home never drops an in-flight upload.
    const savedOpen = await f.asOwner.mutation(api.communityCallMemory.saveEventCallMemory, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
      transcriptText: SAMPLE_TRANSCRIPT,
      replayUrl: "https://zoom.us/rec/share/builder-call",
      consentConfirmed: true,
    });
    const processingInbox = await f.asOwner.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(processingInbox.ended_calls).toHaveLength(1);
    expect(processingInbox.recap_drafts).toEqual([]);

    // Once committed as ready, Home swaps ended_calls -> recap_drafts targeting #General.
    await f.t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId: savedOpen.id as any,
      expectedUpdatedAt: savedOpen.updated_at,
      summaryMd: "Shipped Call Memory with one-click room recaps.",
      takeaways: ["Zero extra tools required."],
      decisions: ["Keep pod calls strictly private."],
      actionItems: ["Review staging."],
      openQuestions: [],
      notes: [],
      nowMs: NOW,
    });

    const readyInbox = await f.asOwner.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(readyInbox.ended_calls).toEqual([]);
    expect(readyInbox.recap_drafts).toHaveLength(1);
    expect(readyInbox.recap_drafts[0]).toMatchObject({
      event_id: String(f.ids.openEventId),
      channel_name: "General",
      is_pod: false,
    });
    expect(readyInbox.recap_drafts[0]?.text).toContain("**Recap: Weekly Builder Call**");

    // Non-manager cannot post or skip the recap.
    await expect(
      f.asMember.mutation(api.communityCallMemory.postEventCallRecap, {
        authSubject: "callmem-member",
        communityId: f.ids.communityId,
        eventId: String(f.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
      }),
    ).rejects.toThrow();

    // @everybody broadcasts are blocked in recap posts.
    await expect(
      f.asOwner.mutation(api.communityCallMemory.postEventCallRecap, {
        authSubject: "callmem-owner",
        communityId: f.ids.communityId,
        eventId: String(f.ids.openEventId),
        occurrenceStartsAt: CALL_TIME,
        text: "Hey @everybody here is the recap",
      }),
    ).rejects.toThrow("interaction_mention_everybody_not_allowed");

    // One-click approve posts to #General as community_agent attributed to owner, idempotently.
    const posted1 = await f.asOwner.mutation(api.communityCallMemory.postEventCallRecap, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
    });
    expect(posted1.ok).toBe(true);
    expect(posted1.alreadyPosted).toBe(false);
    expect(posted1.channelName).toBe("General");
    expect(posted1.rootId).toBeTruthy();

    const posted2 = await f.asOwner.mutation(api.communityCallMemory.postEventCallRecap, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      eventId: String(f.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
    });
    expect(posted2.alreadyPosted).toBe(true);
    expect(posted2.rootId).toBe(posted1.rootId);

    const openRoots = await f.t.run(async ({ db }) =>
      (await db.query("communityInteractionRoots").collect()).filter(
        (r: any) => String(r.channelId) === String(f.ids.openChannelId),
      ),
    );
    expect(openRoots).toHaveLength(1);
    expect(openRoots[0]?.actorType).toBe("community_agent");
    expect(String(openRoots[0]?.actorUserId)).toBe(String(f.ids.ownerId));

    // Pod call recap draft stays strictly out of open Home inbox and posts ONLY into the pod channel.
    const savedPod = await f.asPodHost.mutation(api.communityCallMemory.saveEventCallMemory, {
      authSubject: "callmem-pod-host",
      communityId: f.ids.communityId,
      eventId: String(f.ids.podEventId),
      occurrenceStartsAt: CALL_TIME,
      transcriptText: SAMPLE_TRANSCRIPT,
      consentConfirmed: true,
    });
    await f.t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId: savedPod.id as any,
      expectedUpdatedAt: savedPod.updated_at,
      summaryMd: "Confidential pod milestones locked.",
      takeaways: ["Pod-only deliverable."],
      decisions: [],
      actionItems: [],
      openQuestions: [],
      notes: [],
      nowMs: NOW,
    });

    const afterPodInbox = await f.asOwner.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(afterPodInbox.recap_drafts).toEqual([]);

    const podPosted = await f.asPodHost.mutation(api.communityCallMemory.postEventCallRecap, {
      authSubject: "callmem-pod-host",
      communityId: f.ids.communityId,
      eventId: String(f.ids.podEventId),
      occurrenceStartsAt: CALL_TIME,
    });
    expect(podPosted.ok).toBe(true);
    expect(podPosted.channelName).toBe("Founders Pod");

    const podRoots = await f.t.run(async ({ db }) =>
      (await db.query("communityInteractionRoots").collect()).filter(
        (r: any) => String(r.channelId) === String(f.ids.podChannelId),
      ),
    );
    expect(podRoots).toHaveLength(1);
    expect(String(podRoots[0]?.actorUserId)).toBe(String(f.ids.podHostId));
  });

  test("post-call nudge cron delivers one private Guide check-in per ended call, respects dismiss and mute, and skips non-Chief-of-Staff tiers", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });

    // First run nudges both the open-call owner and the pod-call host once each.
    const first = await f.t.mutation(
      internal.communityCallMemory.nudgeHostsAfterEndedCallsInternal,
      { nowMs: NOW },
    );
    expect(first.nudged).toBe(2);

    const messages = await f.t.run(async ({ db }) => await db.query("cloudMessages").collect());
    expect(messages).toHaveLength(2);
    expect(messages.some((m: any) => String(m.contentJson?.text ?? "").includes("Weekly Builder Call"))).toBe(true);
    expect(messages.some((m: any) => String(m.contentJson?.text ?? "").includes("Founders Pod Sync"))).toBe(true);

    // Second run is strictly idempotent: zero duplicate nudges.
    const second = await f.t.mutation(
      internal.communityCallMemory.nudgeHostsAfterEndedCallsInternal,
      { nowMs: NOW + 15 * 60_000 },
    );
    expect(second.nudged).toBe(0);

    // Dismissing an ended call removes it from Home and prevents the cron from nudging it.
    const f2 = await makeFixture({ tier: "chief_of_staff" });
    await f2.asOwner.mutation(api.communityCallMemory.dismissEndedCallPrompt, {
      authSubject: "callmem-owner",
      communityId: f2.ids.communityId,
      eventId: String(f2.ids.openEventId),
      occurrenceStartsAt: CALL_TIME,
    });
    const inboxAfterDismiss = await f2.asOwner.query(
      api.communityCallMemory.listCallMemoryHomeInbox,
      {
        authSubject: "callmem-owner",
        communityId: f2.ids.communityId,
        nowMs: NOW,
      },
    );
    expect(inboxAfterDismiss.ended_calls).toEqual([]);

    // Pause check-ins for pod host so neither call should be nudged.
    await f2.t.run(async ({ db }) => {
      await db.insert("communityMemberSettings", {
        communityId: f2.ids.communityId,
        userId: f2.ids.podHostId,
        muted: false,
        builderCoachMuted: true,
        createdAt: NOW,
        updatedAt: NOW,
      } as any);
    });
    const skippedRun = await f2.t.mutation(
      internal.communityCallMemory.nudgeHostsAfterEndedCallsInternal,
      { nowMs: NOW },
    );
    expect(skippedRun.nudged).toBe(0);

    // Guide tier communities never receive Chief of Staff post-call nudges.
    const guide = await makeFixture({ tier: "guide" });
    const guideRun = await guide.t.mutation(
      internal.communityCallMemory.nudgeHostsAfterEndedCallsInternal,
      { nowMs: NOW },
    );
    expect(guideRun.nudged).toBe(0);
  });

  test("Home call inbox finds older recurring series even when 50 newer events exist", async () => {
    const f = await makeFixture({ tier: "chief_of_staff" });
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const recurringEventId = await f.t.run(async ({ db }) => {
      // Create an older weekly series started 20 weeks ago whose latest occurrence ended 1h ago.
      const recId = await db.insert("communityEvents", {
        communityId: f.ids.communityId,
        createdByUserId: f.ids.ownerId,
        title: "Long-Running Weekly Office Hours",
        startsAt: CALL_TIME - 20 * WEEK_MS,
        endsAt: CALL_TIME - 20 * WEEK_MS + 3_600_000,
        timezone: "UTC",
        locationType: "online",
        visibility: "members",
        status: "live",
        recurrenceFrequency: "weekly",
        recurrenceInterval: 1,
        createdAt: CALL_TIME - 20 * WEEK_MS,
        updatedAt: CALL_TIME - 20 * WEEK_MS,
      } as any);

      // Crowd the table with 50 newer one-off events in the past 60 days.
      for (let i = 1; i <= 50; i += 1) {
        await db.insert("communityEvents", {
          communityId: f.ids.communityId,
          createdByUserId: f.ids.ownerId,
          title: `Older One-Off ${i}`,
          startsAt: CALL_TIME - (10 + i) * 24 * 60 * 60 * 1000,
          endsAt: CALL_TIME - (10 + i) * 24 * 60 * 60 * 1000 + 3_600_000,
          timezone: "UTC",
          locationType: "online",
          visibility: "members",
          status: "live",
          createdAt: NOW - i * 1000,
          updatedAt: NOW - i * 1000,
        } as any);
      }
      return recId;
    });

    const inbox = await f.asOwner.query(api.communityCallMemory.listCallMemoryHomeInbox, {
      authSubject: "callmem-owner",
      communityId: f.ids.communityId,
      nowMs: NOW,
    });
    expect(inbox.ended_calls.some((c) => c.event_id === String(recurringEventId))).toBe(true);
  });
});
