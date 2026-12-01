/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { communityScopeKey, notesByUpdated } from "./communityNotesStore";

const modules = import.meta.glob([
  "./communityCallRooms.ts",
  "./communityCallMemory.ts",
  "./communityEvents.ts",
  "./communityPods.ts",
  "./communityMemory.ts",
  "./communityNotesStore.ts",
  "./founderInference.ts",
  "./threads.ts",
  "./communityInteractions.ts",
  "./_generated/**/*.*s",
]);

const NOW = Date.now();
const CALL_START = NOW + 5 * 60 * 1000;
const CALL_END = CALL_START + 60 * 60 * 1000;

async function makeFixture(options?: { tier?: "free" | "guide" | "chief_of_staff" }) {
  const tier = options?.tier ?? "chief_of_staff";
  const t = convexTest(schema, modules);
  const ids = await t.run(async ({ db }) => {
    const insertUser = async (authSubject: string, displayName: string, handle: string) => {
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

    const ownerId = await insertUser("sub-owner", "Neil Host", "neil");
    const memberId = await insertUser("sub-member", "Rashid Member", "rashid");
    const outsiderPodMemberId = await insertUser("sub-outsider", "Alex Other", "alex");

    const communityId = await db.insert("communities", {
      ownerId,
      name: "Builders HQ",
      slug: "builders-hq",
      visibility: "published",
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
    await db.insert("communityMemberships", {
      communityId,
      userId: outsiderPodMemberId,
      role: "member",
      state: "active",
      activationSequence: 1,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    } as any);

    const generalChannelId = await db.insert("communityChannels", {
      communityId,
      systemRole: "general",
      slug: "general",
      name: "general",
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
      purpose: "Private weekly founders mastermind",
      visibility: "hidden",
      hostUserIds: [ownerId],
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });
    await db.insert("communityChannelParticipants", {
      communityId,
      channelId: podChannelId,
      principalKey: `user:${String(ownerId)}`,
      membershipId: ownerMembershipId,
      membershipActivationSequence: 1,
      status: "active",
      createdByUserId: ownerId,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });
    await db.insert("communityChannelParticipants", {
      communityId,
      channelId: podChannelId,
      principalKey: `user:${String(memberId)}`,
      membershipId: memberMembershipId,
      membershipActivationSequence: 1,
      status: "active",
      createdByUserId: ownerId,
      createdAt: NOW - 10_000_000,
      updatedAt: NOW,
    });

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

    return {
      ownerId,
      memberId,
      outsiderPodMemberId,
      communityId,
      generalChannelId,
      podChannelId,
    };
  });

  const asOwner = t.withIdentity({ subject: "sub-owner" });
  const asMember = t.withIdentity({ subject: "sub-member" });
  const asOutsider = t.withIdentity({ subject: "sub-outsider" });

  return { t, asOwner, asMember, asOutsider, ids };
}

const originalEnv = { ...process.env };

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...originalEnv };
});

describe("convex/communityCallRooms", () => {
  test("blocks Free communities from creating built-in Polynet Room events", async () => {
    const { asOwner, ids } = await makeFixture({ tier: "free" });
    await expect(
      asOwner.mutation(api.communityEvents.saveCommunityEvent, {
        userId: ids.ownerId,
        eventId: null,
        payload: {
          community_id: String(ids.communityId),
          title: "Friday Call",
          starts_at: new Date(CALL_START).toISOString(),
          ends_at: new Date(CALL_END).toISOString(),
          timezone: "UTC",
          location_type: "online",
          call_room_provider: "polynet",
        },
      }),
    ).rejects.toThrow("call_room_plan_required");
  });

  test("lazily creates a RealtimeKit meeting on first join, reuses it for members, and enforces tier presets", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";

    const fetchCalls: Array<{ url: string; body: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        fetchCalls.push({ url: String(url), body });
        if (String(url).endsWith("/meetings")) {
          return new Response(JSON.stringify({ data: { id: "cf-meeting-friday-1" } }), {
            status: 201,
          });
        }
        if (String(url).includes("/participants")) {
          return new Response(
            JSON.stringify({ data: { token: `jwt-${body.preset_name}-${body.custom_participant_id}` } }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const { asOwner, asMember, ids } = await makeFixture({ tier: "chief_of_staff" });
    const event = await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      userId: ids.ownerId,
      eventId: null,
      payload: {
        community_id: String(ids.communityId),
        title: "Weekly Friday Call",
        starts_at: new Date(CALL_START).toISOString(),
        ends_at: new Date(CALL_END).toISOString(),
        timezone: "UTC",
        location_type: "online",
        call_room_provider: "polynet",
        call_visibility: "members",
      },
    });
    expect(event.call_room_provider).toBe("polynet");
    expect(event.location_label).toBe("Polynet Room");

    // Host joins first -> creates meeting with transcribe_on_end: true & host preset
    const hostJoin = await asOwner.action(api.communityCallRooms.joinEventCallRoom, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(hostJoin.meeting_id).toBe("cf-meeting-friday-1");
    expect(hostJoin.is_host).toBe(true);
    expect(hostJoin.transcribe_on_end).toBe(true);
    expect(hostJoin.auth_token).toContain("group_call_host");

    // Member joins second -> reuses existing meeting, gets participant preset
    const memberJoin = await asMember.action(api.communityCallRooms.joinEventCallRoom, {
      userId: ids.memberId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(memberJoin.meeting_id).toBe("cf-meeting-friday-1");
    expect(memberJoin.is_host).toBe(false);
    expect(memberJoin.auth_token).toContain("group_call_participant");

    // Only 1 /meetings POST call across both joins
    const meetingCreateCalls = fetchCalls.filter((c) => c.url.endsWith("/meetings"));
    expect(meetingCreateCalls).toHaveLength(1);
    expect(meetingCreateCalls[0]!.body.transcribe_on_end).toBe(true);
    expect(meetingCreateCalls[0]!.body.summarize_on_end).toBe(false);

    const status = await asMember.query(api.communityCallRooms.getEventCallRoomStatus, {
      userId: ids.memberId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(status.status).toBe("live");
    expect(status.attendee_count).toBe(2);
    expect(status.max_participants).toBe(100);
  });

  test("Guide ($20/mo) allows live rooms up to 25 people with autoTranscribe disabled", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";

    const { asOwner, ids } = await makeFixture({ tier: "guide" });
    const event = await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      userId: ids.ownerId,
      eventId: null,
      payload: {
        community_id: String(ids.communityId),
        title: "Guide Office Hours",
        starts_at: new Date(CALL_START).toISOString(),
        ends_at: new Date(CALL_END).toISOString(),
        timezone: "UTC",
        location_type: "online",
        call_room_provider: "polynet",
      },
    });

    const status = await asOwner.query(api.communityCallRooms.getEventCallRoomStatus, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(status.can_join_now).toBe(true);
    expect(status.max_participants).toBe(25);
    expect(status.monthly_minutes_limit).toBe(5_000);
    expect(status.auto_transcribe).toBe(false);
  });

  test("enforces Pod membership gate on Pod-only Polynet Rooms", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";

    const { asOwner, asMember, asOutsider, ids } = await makeFixture({ tier: "chief_of_staff" });
    const podEvent = await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      userId: ids.ownerId,
      eventId: null,
      payload: {
        community_id: String(ids.communityId),
        pod_channel_id: String(ids.podChannelId),
        title: "Founders Pod Weekly",
        starts_at: new Date(CALL_START).toISOString(),
        ends_at: new Date(CALL_END).toISOString(),
        timezone: "UTC",
        location_type: "online",
        call_room_provider: "polynet",
      },
    });

    // Community member who is NOT in the pod fails closed
    await expect(
      asOutsider.query(api.communityCallRooms.getEventCallRoomStatus, {
        userId: ids.outsiderPodMemberId,
        communityId: ids.communityId,
        eventId: podEvent.parent_event_id,
        occurrenceStartsAt: CALL_START,
      }),
    ).rejects.toThrow("community_event_not_found");

    // Pod member succeeds
    const podMemberStatus = await asMember.query(api.communityCallRooms.getEventCallRoomStatus, {
      userId: ids.memberId,
      communityId: ids.communityId,
      eventId: podEvent.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(podMemberStatus.can_join_now).toBe(true);
  });

  test("ingests RealtimeKit transcript webhook into Call Memory, logs cost, and enforces hosts_only privacy wall", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";

    const { t, asOwner, asMember, ids } = await makeFixture({ tier: "chief_of_staff" });
    const event = await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      userId: ids.ownerId,
      eventId: null,
      payload: {
        community_id: String(ids.communityId),
        title: "Private Host Strategy Call",
        starts_at: new Date(CALL_START).toISOString(),
        ends_at: new Date(CALL_END).toISOString(),
        timezone: "UTC",
        location_type: "online",
        call_room_provider: "polynet",
        call_visibility: "hosts_only",
      },
    });

    const roomId = await t.run(async ({ db }) => {
      return await db.insert("communityCallRooms", {
        communityId: ids.communityId,
        scopeKey: communityScopeKey(ids.communityId),
        eventId: event.parent_event_id as any,
        occurrenceStartsAt: CALL_START,
        provider: "cloudflare_realtimekit",
        providerMeetingId: "cf-meeting-private-1",
        status: "live",
        transcribeOnEnd: true,
        recordOnStart: false,
        createdByUserId: ids.ownerId,
        attendedUserIds: [ids.ownerId, ids.memberId],
        startedAt: CALL_START,
        createdAt: CALL_START,
        updatedAt: CALL_START,
      });
    });

    // 1. meeting.ended updates duration + logs provider cost
    const endRes = await t.mutation(internal.communityCallRooms.recordRealtimeKitWebhookEventInternal, {
      eventType: "meeting.ended",
      webhookUuid: "wh-1",
      meetingId: "cf-meeting-private-1",
      sessionId: "sess-1",
      startedAtIso: new Date(CALL_START).toISOString(),
      endedAtIso: new Date(CALL_START + 30 * 60_000).toISOString(),
      nowMs: CALL_START + 30 * 60_000,
    });
    expect(endRes.status).toBe("transcribing");

    // 2. ingestRealtimeKitTranscriptInternal downloads speaker-labeled JSON and commits Call Memory
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            {
              name: "Neil Host",
              transcript: "We decided to keep our pricing experiment confidential until next month.",
              timestamp: 1000,
            },
            {
              name: "Rashid Member",
              transcript: "Agreed, let's review the onboarding conversion metrics before sharing.",
              timestamp: 2000,
            },
          ]),
          { status: 200 },
        ),
      ),
    );

    const ingestRes = await t.action(internal.communityCallRooms.ingestRealtimeKitTranscriptInternal, {
      roomId,
      meetingId: "cf-meeting-private-1",
      sessionId: "sess-1",
      transcriptDownloadUrl: "https://pub-1234.r2.dev/realtime-kit/transcripts/sess-1.json",
      nowMs: CALL_START + 31 * 60_000,
    });
    expect(ingestRes.ok).toBe(true);
    expect(ingestRes.callMemoryId).toBeTruthy();

    // Simulate model commit completing for the hosts_only call
    const memDoc: any = await t.run(async ({ db }) => db.get(ingestRes.callMemoryId));
    await t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId: ingestRes.callMemoryId,
      expectedUpdatedAt: Number(memDoc!.updatedAt),
      summaryMd: "Private leadership pricing review.",
      takeaways: ["Keep pricing experiment private until next month."],
      decisions: ["Review onboarding metrics first."],
      actionItems: [],
      openQuestions: [],
      notes: [
        {
          title: "Confidential Pricing Plan",
          body: "Leadership will keep this pricing tier private for 30 days.",
        },
      ],
      nowMs: CALL_START + 32 * 60_000,
    });

    // Regular member CANNOT see hosts_only recap
    const memberLookup = await asMember.query(api.communityCallMemory.getEventCallMemory, {
      userId: ids.memberId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(memberLookup.memory).toBeNull();

    // Host CAN see hosts_only recap, and NO public #general draft or community notes were published
    const hostLookup = await asOwner.query(api.communityCallMemory.getEventCallMemory, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(hostLookup.memory?.summary_md).toBe("Private leadership pricing review.");
    expect(hostLookup.memory?.visibility).toBe("hosts_only");
    expect(hostLookup.memory?.recap_post_status).toBeNull();

    const leakedNotes = await t.run(async ({ db }) =>
      notesByUpdated({ db }, communityScopeKey(ids.communityId)).collect(),
    );
    expect(leakedNotes).toHaveLength(0);

    // Provider cost entry was recorded
    const costRows = await t.run(async ({ db }) =>
      db.query("providerCostEntries").collect(),
    );
    expect(costRows.some((r) => r.component === "call_room_realtimekit")).toBe(true);
  });
});
