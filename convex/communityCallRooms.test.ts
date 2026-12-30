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
    // The transcriber is told the names it mishears ("Pollinut").
    const created = fetchCalls.find((call) => call.url.endsWith("/meetings"));
    expect(created?.body.ai_config.transcription.keywords).toEqual(["Polynet", "Builders HQ"]);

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

  test("Guide ($20/mo) records the replay into Knowledge → Calls without an AI recap", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";
    process.env.CLOUDFLARE_R2_BUCKET = "polynet-call-recordings";
    process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = "AKIA_R2_TEST";
    process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = "SECRET_R2_TEST";

    const meetingBodies: any[] = [];
    const recordingPosts: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (String(url).endsWith("/meetings")) {
          meetingBodies.push(body);
          return new Response(JSON.stringify({ data: { id: "cf-meeting-guide-1" } }), { status: 201 });
        }
        if (String(url).endsWith("/recordings")) {
          recordingPosts.push(body);
          return new Response(JSON.stringify({ data: { id: "rec-guide-1" } }), { status: 201 });
        }
        if (String(url).includes("/participants")) {
          return new Response(JSON.stringify({ data: { token: "jwt-guide" } }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const { t, asOwner, asMember, ids } = await makeFixture({ tier: "guide" });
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
        call_visibility: "members",
      },
    });

    const joined = await asOwner.action(api.communityCallRooms.joinEventCallRoom, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(joined.record_on_start).toBe(true);
    expect(joined.transcribe_on_end).toBe(false);
    // No host-set name: the room calls it "Guide", never the community's name.
    expect(joined.guide_name).toBe("Guide");

    const startedRes: any = await t.mutation(
      internal.communityCallRooms.recordRealtimeKitWebhookEventInternal,
      {
        eventType: "meeting.started",
        webhookUuid: "wh-guide-start",
        meetingId: "cf-meeting-guide-1",
        sessionId: "sess-guide-1",
        nowMs: CALL_START + 5_000,
      },
    );
    expect(startedRes.startedRecording).toBe(true);

    const recRes: any = await t.mutation(
      internal.communityCallRooms.recordRealtimeKitWebhookEventInternal,
      {
        eventType: "recording.statusUpdate",
        webhookUuid: "wh-guide-rec",
        meetingId: "cf-meeting-guide-1",
        recordingId: "rec-guide-1",
        recordingStatus: "UPLOADED",
        recordingDurationSeconds: 1500,
        recordingFileName: `${CALL_START}_cf-meeting-guide-1.mp4`,
        nowMs: CALL_START + 26 * 60_000,
      },
    );
    expect(recRes.recordingReady).toBe(true);

    const library = await asMember.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.memberId,
      communityId: ids.communityId,
    });
    expect(library.calls).toHaveLength(1);
    expect(library.calls[0].has_recording).toBe(true);
    expect(library.calls[0].recording_status).toBe("ready");
    expect(library.calls[0].recording_duration_seconds).toBe(1500);
    expect(library.calls[0].summary_md).toBe("");
    expect(library.calls[0].takeaways).toEqual([]);
  });

  test("keeps the call chat with the call: chatSynced → stored once, shown to members, hidden when Private", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";

    const chatCsv = [
      "id,participantId,sessionId,meetingId,displayName,pinned,isEdited,payloadType,payload,createdAt",
      `c1,p1,sess-chat-1,cf-meeting-chat-1,Maya,false,false,TEXT_MESSAGE,"Here's the event link",${new Date(CALL_START + 62_000).toISOString()}`,
      `c2,p2,sess-chat-1,cf-meeting-chat-1,Priya,false,false,TEXT_MESSAGE,"Can we record pod calls too?",${new Date(CALL_START + 120_000).toISOString()}`,
    ].join("\n");
    const downloads: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/meetings")) {
          return new Response(JSON.stringify({ data: { id: "cf-meeting-chat-1" } }), { status: 201 });
        }
        if (String(url).includes("/participants")) {
          return new Response(JSON.stringify({ data: { token: "jwt-chat" } }), { status: 201 });
        }
        if (String(url).startsWith("https://rtk-chat.s3.amazonaws.com/")) {
          const headers = new Headers(init?.headers);
          downloads.push({ url: String(url), auth: headers.get("authorization") });
          return new Response(chatCsv, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const { t, asOwner, asMember, ids } = await makeFixture({ tier: "guide" });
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
        call_visibility: "members",
      },
    });
    await asOwner.action(api.communityCallRooms.joinEventCallRoom, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });

    const synced: any = await t.mutation(internal.communityCallRooms.recordRealtimeKitWebhookEventInternal, {
      eventType: "meeting.chatSynced",
      webhookUuid: "wh-chat-1",
      meetingId: "cf-meeting-chat-1",
      sessionId: "sess-chat-1",
      chatDownloadUrl: "https://rtk-chat.s3.amazonaws.com/sess-chat-1.csv?X-Amz-Signature=abc",
      nowMs: CALL_END + 60_000,
    });
    expect(synced.scheduledChat).toBe(true);

    const roomRow: any = await t.run(async ({ db }) =>
      db
        .query("communityCallRooms")
        .withIndex("by_providerMeetingId", (q: any) => q.eq("providerMeetingId", "cf-meeting-chat-1"))
        .first(),
    );
    const first: any = await t.action(internal.communityCallRooms.ingestRealtimeKitChatInternal, {
      roomId: roomRow._id,
      sessionId: "sess-chat-1",
      chatDownloadUrl: "https://rtk-chat.s3.amazonaws.com/sess-chat-1.csv?X-Amz-Signature=abc",
    });
    expect(first).toEqual({ ok: true, stored: 2 });
    // Presigned download: the Cloudflare API token never goes to S3.
    expect(downloads).toEqual([
      { url: "https://rtk-chat.s3.amazonaws.com/sess-chat-1.csv?X-Amz-Signature=abc", auth: null },
    ]);
    // The fallback after meeting.ended finds it already stored and does nothing.
    const again: any = await t.action(internal.communityCallRooms.ingestRealtimeKitChatInternal, {
      roomId: roomRow._id,
      sessionId: "sess-chat-1",
    });
    expect(again).toEqual({ ok: true, skipped: true });

    const library = await asMember.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.memberId,
      communityId: ids.communityId,
    });
    expect(library.calls).toHaveLength(1);
    expect(library.calls[0].chat_count).toBe(2);

    const record = await asMember.query(api.communityCallMemory.getCallRecord, {
      userId: ids.memberId,
      communityId: ids.communityId,
      callMemoryId: library.calls[0].id,
    });
    // Who came: the owner joined the room.
    expect(record.attendees).toHaveLength(1);
    expect(record.chat.map((m: any) => [m.name, m.text])).toEqual([
      ["Maya", "Here's the event link"],
      ["Priya", "Can we record pod calls too?"],
    ]);

    await asOwner.mutation(api.communityCallMemory.setCallMemoryVisibility, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      callMemoryId: library.calls[0].id,
      visibility: "hosts_only",
    });
    await expect(
      asMember.query(api.communityCallMemory.getCallRecord, {
        userId: ids.memberId,
        communityId: ids.communityId,
        callMemoryId: library.calls[0].id,
      }),
    ).rejects.toThrow("call_memory_not_found");
    const hostRecord = await asOwner.query(api.communityCallMemory.getCallRecord, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      callMemoryId: library.calls[0].id,
    });
    expect(hostRecord.chat).toHaveLength(2);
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
    expect(podMemberStatus.auto_transcribe).toBe(true);
    await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      eventId: podEvent.parent_event_id, payload: { call_recording_enabled: false },
    });
    const unrecorded = await asMember.query(api.communityCallRooms.getEventCallRoomStatus, {
      communityId: ids.communityId, eventId: podEvent.parent_event_id, occurrenceStartsAt: CALL_START,
    });
    expect(unrecorded).toMatchObject({ can_join_now: true, auto_record: false, auto_transcribe: false });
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

  test("records direct-to-R2, lists Knowledge & Pod call libraries, mints scoped playback URLs, and enforces instant visibility flip", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "cf_acct_1";
    process.env.CLOUDFLARE_REALTIMEKIT_APP_ID = "rtk_app_1";
    process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN = "cf_tok_1";
    process.env.CLOUDFLARE_R2_BUCKET = "polynet-call-recordings";
    process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = "AKIA_R2_TEST";
    process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = "SECRET_R2_TEST";

    const recordingPosts: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (String(url).endsWith("/meetings")) {
          return new Response(JSON.stringify({ data: { id: "cf-meeting-r2-1" } }), { status: 201 });
        }
        if (String(url).endsWith("/recordings")) {
          recordingPosts.push(body);
          return new Response(JSON.stringify({ data: { id: "rec-r2-1" } }), { status: 201 });
        }
        if (String(url).includes("/participants")) {
          return new Response(JSON.stringify({ data: { token: "jwt-host-r2" } }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const { t, asOwner, asMember, asOutsider, ids } = await makeFixture({ tier: "chief_of_staff" });
    const event = await asOwner.mutation(api.communityEvents.saveCommunityEvent, {
      userId: ids.ownerId,
      eventId: null,
      payload: {
        community_id: String(ids.communityId),
        title: "Weekly Friday All-Hands",
        starts_at: new Date(CALL_START).toISOString(),
        ends_at: new Date(CALL_END).toISOString(),
        timezone: "UTC",
        location_type: "online",
        call_room_provider: "polynet",
        call_recording_enabled: true,
        call_visibility: "members",
      },
    });

    // First join does NOT prematurely start recording before WebRTC connects;
    // recording starts cleanly when `meeting.started` webhook fires.
    const joined = await asOwner.action(api.communityCallRooms.joinEventCallRoom, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      eventId: event.parent_event_id,
      occurrenceStartsAt: CALL_START,
    });
    expect(joined.record_on_start).toBe(true);
    expect(recordingPosts).toHaveLength(0);

    const startedRes: any = await t.mutation(
      internal.communityCallRooms.recordRealtimeKitWebhookEventInternal,
      {
        eventType: "meeting.started",
        webhookUuid: "wh-start-1",
        meetingId: "cf-meeting-r2-1",
        sessionId: "sess-r2-1",
        nowMs: CALL_START + 5_000,
      },
    );
    expect(startedRes.startedRecording).toBe(true);

    const roomRow: any = await t.run(async ({ db }) =>
      db
        .query("communityCallRooms")
        .withIndex("by_providerMeetingId", (q: any) => q.eq("providerMeetingId", "cf-meeting-r2-1"))
        .first(),
    );
    const startRecActionRes = await t.action(
      internal.communityCallRooms.startRealtimeKitRecordingInternal,
      {
        roomId: roomRow._id,
        meetingId: "cf-meeting-r2-1",
      },
    );
    expect(startRecActionRes.ok).toBe(true);
    expect(recordingPosts).toHaveLength(1);
    expect(recordingPosts[0].file_name_prefix).toBe(String(CALL_START));
    expect(recordingPosts[0].storage_config.bucket).toBe("polynet-call-recordings");
    expect(recordingPosts[0].storage_config.type).toBe("cloudflare");
    expect(recordingPosts[0].storage_config.secret).toBe("SECRET_R2_TEST");

    // 1. recording.statusUpdate arrives BEFORE meeting.transcript (race-order test)
    const recRes: any = await t.mutation(
      internal.communityCallRooms.recordRealtimeKitWebhookEventInternal,
      {
        eventType: "recording.statusUpdate",
        webhookUuid: "wh-rec-1",
        meetingId: "cf-meeting-r2-1",
        recordingId: "rec-r2-1",
        recordingStatus: "UPLOADED",
        recordingDurationSeconds: 1800,
        recordingPath: recordingPosts[0].storage_config.path,
        recordingFileName: `${CALL_START}_cf-meeting-r2-1.mp4`,
        nowMs: CALL_START + 31 * 60_000,
      },
    );
    expect(recRes.recordingReady).toBe(true);
    const callMemoryId = recRes.callMemoryId;

    // 2. Commit ready recap + a learned guide note
    const memDoc: any = await t.run(async ({ db }) => db.get(callMemoryId));
    await t.mutation(internal.communityCallMemory.commitCallMemoryResultInternal, {
      callMemoryId,
      expectedUpdatedAt: Number(memDoc.updatedAt),
      summaryMd: "We launched Polynet Rooms with automatic Knowledge replays.",
      takeaways: ["Replays land automatically in Knowledge."],
      decisions: ["Run Friday calls inside Polynet Rooms."],
      actionItems: [],
      openQuestions: [],
      notes: [
        {
          title: "Friday Call Format",
          body: "Weekly Friday calls run inside Polynet Rooms with automatic replays in Knowledge.",
        },
      ],
      nowMs: CALL_START + 32 * 60_000,
    });

    // 3. Community Knowledge library shows the call to regular members with has_recording: true
    const memberLib = await asMember.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.memberId,
      communityId: ids.communityId,
    });
    expect(memberLib.calls).toHaveLength(1);
    expect(memberLib.calls[0]!.has_recording).toBe(true);
    expect(memberLib.calls[0]!.recording_duration_seconds).toBe(1800);

    // Pod library does NOT leak community calls
    const podLib = await asMember.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.memberId,
      communityId: ids.communityId,
      podChannelId: ids.podChannelId,
    });
    expect(podLib.calls).toHaveLength(0);

    // 4. Member can mint a SigV4 presigned playback URL while call is visible to members
    const playback = await asMember.action(api.communityCallRooms.getCallRecordingPlaybackUrl, {
      userId: ids.memberId,
      communityId: ids.communityId,
      callMemoryId: String(callMemoryId),
    });
    expect(playback.playback_url).toContain("https://cf_acct_1.r2.cloudflarestorage.com/polynet-call-recordings/");
    expect(playback.playback_url).toContain("X-Amz-Signature=");
    expect(playback.duration_seconds).toBe(1800);

    // 5. Host flips visibility to hosts_only -> removes learned note, skips pending draft, blocks member playback & library read
    const flipped = await asOwner.mutation(api.communityCallMemory.setCallMemoryVisibility, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      callMemoryId: String(callMemoryId),
      visibility: "hosts_only",
    });
    expect(flipped.visibility).toBe("hosts_only");
    expect(flipped.removedNotes).toBe(1);

    const memberLibAfter = await asMember.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.memberId,
      communityId: ids.communityId,
    });
    expect(memberLibAfter.calls).toHaveLength(0);

    const hostLibAfter = await asOwner.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.ownerId,
      communityId: ids.communityId,
    });
    expect(hostLibAfter.calls).toHaveLength(1);
    expect(hostLibAfter.calls[0]!.visibility).toBe("hosts_only");

    await expect(
      asMember.action(api.communityCallRooms.getCallRecordingPlaybackUrl, {
        userId: ids.memberId,
        communityId: ids.communityId,
        callMemoryId: String(callMemoryId),
      }),
    ).rejects.toThrow("call_recording_not_found");

    // Host still gets playback URL on hosts_only call
    const hostPlayback = await asOwner.action(api.communityCallRooms.getCallRecordingPlaybackUrl, {
      userId: ids.ownerId,
      communityId: ids.communityId,
      callMemoryId: String(callMemoryId),
    });
    expect(hostPlayback.playback_url).toContain("X-Amz-Signature=");

    // Non-pod outsider cannot list pod call library
    const outsiderPodLib = await asOutsider.query(api.communityCallMemory.listCommunityCallLibrary, {
      userId: ids.outsiderPodMemberId,
      communityId: ids.communityId,
      podChannelId: ids.podChannelId,
    });
    expect(outsiderPodLib.calls).toHaveLength(0);
  });
});
