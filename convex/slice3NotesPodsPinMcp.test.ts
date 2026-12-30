/// <reference types="vite/client" />

import { describe, expect, onTestFinished, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { executePolynetCanonicalTool } from "./polynetCanonicalExecutor";
import { actionTool, translateActionTool } from "../shared/actionTools";

const modules = import.meta.glob(["./*.ts", "!./*.test.ts", "./_generated/**/*.*s"]);

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SLUG = "slice3-club";
const ROOT = `/communities/${SLUG}/`;

async function seedWorld(t: ReturnType<typeof convexTest>, opts: { planTier?: "free" | "guide" | "chief_of_staff"; agentEnabled?: boolean } = {}) {
  const now = Date.now();
  const planTier = opts.planTier ?? "chief_of_staff";
  const agentEnabled = opts.agentEnabled ?? true;

  return await t.run(async (ctx) => {
    const insertUser = (subject: string, displayName: string, handle: string) =>
      ctx.db.insert("users", {
        authSubject: subject,
        displayName,
        handle,
        normalizedHandle: handle,
        createdAt: now - 30 * DAY_MS,
        updatedAt: now - 30 * DAY_MS,
      });

    const ownerId = await insertUser("sub_owner", "Neil Owner", "neil");
    const adminId = await insertUser("sub_admin", "Ada Admin", "ada");
    const modId = await insertUser("sub_mod", "Max Mod", "max");
    const samId = await insertUser("sub_sam", "Sam Member", "sam");
    const julesId = await insertUser("sub_jules", "Jules Paying", "jules");
    const planMemberId = await insertUser("sub_plan", "Pat Plan", "pat");
    const outsiderId = await insertUser("sub_outsider", "Owen Outsider", "owen");

    const communityId = await ctx.db.insert("communities", {
      slug: SLUG,
      name: "Slice 3 Club",
      ownerId,
      visibility: "published",
      inferenceFundingPolicy: "managed_required",
      entryPolicy: "open",
      activeMemberCount: 6,
      createdAt: now - 20 * DAY_MS,
      updatedAt: now - DAY_MS,
    });

    if (planTier !== "free") {
      await ctx.db.insert("founderSubscriptions", {
        communityId,
        ownerUserId: ownerId,
        provider: "stripe",
        providerCustomerId: "cus_slice3",
        providerSubscriptionId: `sub_slice3_${planTier}`,
        providerPriceId: planTier === "chief_of_staff" ? "price_cos" : "price_guide",
        planTier,
        status: "active",
        currentPeriodStartAt: now - 5 * DAY_MS,
        currentPeriodEndAt: now + 25 * DAY_MS,
        cancelAtPeriodEnd: false,
        lastProviderEventCreatedAt: now - 5 * DAY_MS,
        createdAt: now - 5 * DAY_MS,
        updatedAt: now - 5 * DAY_MS,
      });
    }

    if (!agentEnabled) {
      await ctx.db.insert("communityAgentConfigs", {
        communityId,
        systemPrompt: "",
        agentEnabled: false,
        agentDisplayName: "Slice 3 Guide",
        createdAt: now - DAY_MS,
        updatedAt: now - DAY_MS,
      });
    }

    const generalChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      slug: "general",
      name: "General",
      normalizedName: "general",
      accessMode: "all_members",
      postingPolicy: "members",
      systemRole: "general",
      status: "active",
      position: 0,
      createdByUserId: ownerId,
      createdAt: now - 20 * DAY_MS,
      updatedAt: now - 20 * DAY_MS,
    });

    // Listed free pod
    const listedPodChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      slug: "founders-pod",
      name: "Founders Pod",
      normalizedName: "founders pod",
      accessMode: "restricted",
      postingPolicy: "members",
      status: "active",
      position: 1,
      createdByUserId: ownerId,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });
    await ctx.db.insert("communityPods", {
      communityId,
      channelId: listedPodChannelId,
      purpose: "Weekly builder accountability",
      visibility: "listed",
      seats: 10,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });

    // Hidden pod
    const hiddenPodChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      slug: "secret-pod",
      name: "Secret Pod",
      normalizedName: "secret pod",
      accessMode: "restricted",
      postingPolicy: "members",
      status: "active",
      position: 2,
      createdByUserId: ownerId,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });
    await ctx.db.insert("communityPods", {
      communityId,
      channelId: hiddenPodChannelId,
      purpose: "Invite-only leadership room",
      visibility: "hidden",
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });

    // Listed paid pod
    const paidPodChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      slug: "vip-pod",
      name: "VIP Pod",
      normalizedName: "vip pod",
      accessMode: "restricted",
      postingPolicy: "members",
      status: "active",
      position: 3,
      createdByUserId: ownerId,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });
    await ctx.db.insert("communityPods", {
      communityId,
      channelId: paidPodChannelId,
      purpose: "Paid mastermind",
      visibility: "listed",
      priceAmountBaseUnits: 5000,
      priceCurrency: "usd",
      providerPriceId: "price_vip_123",
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });

    const addMember = async (userId: any, role: "admin" | "moderator" | "member") =>
      ctx.db.insert("communityMemberships", {
        communityId,
        userId,
        role,
        state: "active",
        activationSequence: 1,
        activatedAt: now - 10 * DAY_MS,
        createdAt: now - 10 * DAY_MS,
        updatedAt: now - 10 * DAY_MS,
      });

    await addMember(adminId, "admin");
    await addMember(modId, "moderator");
    const samMem = await addMember(samId, "member");
    const julesMem = await addMember(julesId, "member");
    const patMem = await addMember(planMemberId, "member");

    // Seed Jules with a PAID seat and Pat with a PLAN seat in founders-pod
    await ctx.db.insert("communityChannelParticipants", {
      communityId,
      channelId: listedPodChannelId,
      principalKey: `user:${String(julesId)}`,
      status: "active",
      reasons: ["paid"],
      membershipId: julesMem,
      membershipActivationSequence: 1,
      createdByUserId: ownerId,
      createdAt: now - 5 * DAY_MS,
      updatedAt: now - 5 * DAY_MS,
    });
    await ctx.db.insert("communityChannelParticipants", {
      communityId,
      channelId: listedPodChannelId,
      principalKey: `user:${String(planMemberId)}`,
      status: "active",
      reasons: ["plan"],
      membershipId: patMem,
      membershipActivationSequence: 1,
      createdByUserId: ownerId,
      createdAt: now - 5 * DAY_MS,
      updatedAt: now - 5 * DAY_MS,
    });

    // Seed a live post in General for pin/unpin testing
    const rootId = await ctx.db.insert("communityInteractionRoots", {
      communityId,
      channelId: generalChannelId,
      actorType: "human",
      actorUserId: ownerId,
      kind: "discussion",
      status: "live",
      visibilityScope: "community",
      contentSummary: "Welcome to Slice 3 Club!",
      replyCount: 0,
      reactionSummary: [],
      idempotencyKey: "root_pin_1",
      createdAt: now - 3 * HOUR_MS,
      updatedAt: now - 3 * HOUR_MS,
    });

    // Seed an existing historical Daily Founder Brief
    await ctx.db.insert("communityFounderBriefs", {
      communityId,
      ownerUserId: ownerId,
      briefDate: "2026-11-20",
      status: "sent",
      windowStartMs: now - 6 * DAY_MS,
      windowEndMs: now - 5 * DAY_MS,
      leaseExpiresAt: now - 5 * DAY_MS,
      attempts: 1,
      writer: "deterministic",
      delivery: {
        threadId: "thread_brief_slice3",
        markdown: "### Yesterday\n- 2 new members joined.",
        emailPayload: {},
        communityLifecycleGeneration: 0,
        writer: "deterministic",
      },
      createdAt: now - 5 * DAY_MS,
      updatedAt: now - 5 * DAY_MS,
      sentAt: now - 5 * DAY_MS,
    });

    return {
      communityId,
      ownerId,
      adminId,
      modId,
      samId,
      julesId,
      planMemberId,
      outsiderId,
      samMem,
      generalChannelId,
      listedPodChannelId,
      hiddenPodChannelId,
      paidPodChannelId,
      rootId,
    };
  });
}

function makeDoor(
  t: ReturnType<typeof convexTest>,
  world: Awaited<ReturnType<typeof seedWorld>>,
  who: "owner" | "admin" | "mod" | "sam",
  doorKind: "external_mcp" | "community_agent_for_member",
) {
  const map = {
    owner: { userId: world.ownerId, subject: "sub_owner" },
    admin: { userId: world.adminId, subject: "sub_admin" },
    mod: { userId: world.modId, subject: "sub_mod" },
    sam: { userId: world.samId, subject: "sub_sam" },
  }[who];
  const actor = t.withIdentity({ subject: map.subject });
  const ctxProxy = {
    runQuery: (fn: any, fnArgs: any) => actor.query(fn, fnArgs),
    runMutation: (fn: any, fnArgs: any) => actor.mutation(fn, fnArgs),
    runAction: (fn: any, fnArgs: any) => actor.action(fn, fnArgs),
  };
  return async (
    toolName: string,
    args: Record<string, unknown>,
    opts?: { personSaidYes?: boolean; idempotencyKey?: string },
  ) => {
    const named = actionTool(toolName);
    const translated = named
      ? translateActionTool(
          named,
          { community: SLUG, ...args, ...(opts?.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}) },
          Date.now(),
        )
      : null;
    return await executePolynetCanonicalTool({
      ctx: ctxProxy as any,
      authSubject: map.subject,
      userId: String(map.userId),
      principalKind: doorKind,
      evidenceSurface: doorKind === "external_mcp" ? "external_mcp" : "member_agent_dock",
      ...(doorKind === "external_mcp" ? { ownAiApp: "Claude" } : { mountedCommunityId: String(world.communityId) }),
      toolName: (translated ? translated.toolName : toolName) as any,
      input: translated ? translated.input : args,
      ...(opts?.personSaidYes ? { personSaidYes: true } : {}),
    });
  };
}

describe("Slice 3: Community Notes editing, Pods parity, Channel Pinning, and Daily Brief paused banner", () => {
  test("owners & admins create/update/delete community notes (with Yes/No on delete) and pin/unpin channel posts; members & mods fail closed", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t);

    for (const doorKind of ["external_mcp", "community_agent_for_member"] as const) {
      const owner = makeDoor(t, w, "owner", doorKind);
      const admin = makeDoor(t, w, "admin", doorKind);
      const mod = makeDoor(t, w, "mod", doorKind);
      const sam = makeDoor(t, w, "sam", doorKind);

      // Members and moderators fail closed on notes writes and channel pinning.
      for (const nonBuilder of [mod, sam]) {
        const saveDenied: any = await nonBuilder("polynet_save_community_note", {
          title: "Unauthorized",
          text: "Should fail",
        });
        expect(saveDenied.ok).toBe(false);

        const pinDenied: any = await nonBuilder("polynet_pin_post", {
          channel: "general",
          post: `interaction:root:${String(w.rootId)}`,
        });
        expect(pinDenied.ok).toBe(false);
      }

      // Admin creates a community note.
      const created: any = await admin("polynet_save_community_note", {
        title: `House Guide ${doorKind}`,
        text: "Welcome to our shared community guide.",
      });
      expect(created.ok, JSON.stringify(created)).toBe(true);
      expect(created.value.result.action).toBe("created");
      const slug = created.value.result.slug;

      // Owner updates that note.
      const updated: any = await owner("polynet_save_community_note", {
        slug,
        title: `House Guide ${doorKind} v2`,
        text: "Updated shared community guide.",
      });
      expect(updated.ok).toBe(true);
      expect(updated.value.result).toMatchObject({ action: "updated", slug });

      // Deleting asks Yes/No first, then deletes on Yes.
      const askDel: any = await owner(
        "polynet_delete_community_note",
        { slug },
        { idempotencyKey: `del-note-${doorKind}` },
      );
      expect(askDel.ok).toBe(true);
      expect(askDel.value.status).toBe("waiting_for_person");
      expect(askDel.value.question).toContain(`Delete the community note "House Guide ${doorKind} v2"?`);

      const doneDel: any = await owner(
        "polynet_delete_community_note",
        { slug },
        { personSaidYes: true, idempotencyKey: `del-note-yes-${doorKind}` },
      );
      expect(doneDel.ok).toBe(true);
      expect(doneDel.value.result).toMatchObject({ action: "deleted", slug });

      // Channel pin & unpin.
      const pinRes: any = await admin("polynet_pin_post", {
        channel: "general",
        post: `interaction:root:${String(w.rootId)}`,
      });
      expect(pinRes.ok).toBe(true);
      expect(pinRes.value.result.pinned_post).toBe(`interaction:root:${String(w.rootId)}`);

      const unpinRes: any = await owner("polynet_pin_post", {
        channel: "general",
        post: null,
      });
      expect(unpinRes.ok).toBe(true);
      expect(unpinRes.value.result.pinned_post).toBeNull();
    }
  });

  test("pods builder view & management, paid/plan seat protection, Guide seating confirmation, and member join request fail closed properly", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t);

    const owner = makeDoor(t, w, "owner", "external_mcp");
    const admin = makeDoor(t, w, "admin", "external_mcp");
    const mod = makeDoor(t, w, "mod", "external_mcp");
    const sam = makeDoor(t, w, "sam", "external_mcp");

    // 1. Members & moderators fail closed on builder/pods.json and builder pod actions.
    for (const nonBuilder of [mod, sam]) {
      const readPods: any = await nonBuilder("polynet_read", { path: `${ROOT}builder/pods.json` });
      expect(readPods.ok).toBe(false);

      const updDenied: any = await nonBuilder("polynet_update_pod", {
        pod: "founders-pod",
        purpose: "Hijacked",
      });
      expect(updDenied.ok).toBe(false);
    }

    // 2. Member requests to join listed free pod -> pending; fails closed on hidden & paid pods!
    const hiddenReq: any = await sam("polynet_request_join_pod", { pod: "secret-pod" });
    expect(hiddenReq.ok).toBe(false);
    expect(hiddenReq.code).toBe("pod_not_found");

    const paidReq: any = await sam("polynet_request_join_pod", { pod: "vip-pod" });
    expect(paidReq.ok).toBe(false);
    expect(paidReq.code).toBe("pod_is_paid");

    const listedReq: any = await sam("polynet_request_join_pod", { pod: "founders-pod" }, { idempotencyKey: "req-pod-sam-1" });
    expect(listedReq.ok).toBe(true);
    expect(listedReq.value.result).toMatchObject({ pod: "founders-pod", status: "pending" });

    // Declining and retrying the exact same idempotencyKey replays the original receipt and NEVER reopens the declined request.
    const declineReq: any = await admin("polynet_decide_pod_request", {
      pod: "founders-pod",
      member: "sam",
      approve: false,
    });
    expect(declineReq.ok).toBe(true);
    expect(declineReq.value.result.status).toBe("declined");

    const retryReq: any = await sam("polynet_request_join_pod", { pod: "founders-pod" }, { idempotencyKey: "req-pod-sam-1" });
    expect(retryReq.ok).toBe(true);
    expect(retryReq.value.deduped).toBe(true);
    const reqRowAfterRetry = await t.run((ctx) =>
      ctx.db
        .query("communityPodRequests")
        .withIndex("by_channel_user", (q) => q.eq("channelId", w.listedPodChannelId).eq("userId", w.samId))
        .first(),
    );
    expect(reqRowAfterRetry?.status).toBe("declined");

    // A brand-new request with a fresh idempotency key creates a fresh pending request for the rest of the flow.
    const freshReq: any = await sam("polynet_request_join_pod", { pod: "founders-pod" }, { idempotencyKey: "req-pod-sam-2" });
    expect(freshReq.ok).toBe(true);
    expect(freshReq.value.result).toMatchObject({ pod: "founders-pod", status: "pending" });

    // 3. Builder reads builder/pods.json and sees all 3 pods + Sam's pending request + Jules paid seat + Pat plan seat.
    const podsDoc: any = await admin("polynet_read", { path: `${ROOT}builder/pods.json` });
    expect(podsDoc.ok).toBe(true);
    const podsJson = JSON.parse(podsDoc.value.body);
    expect(podsJson.pod_count).toBe(3);
    const founders = podsJson.pods.find((p: any) => p.slug === "founders-pod");
    expect(founders.requests).toHaveLength(1);
    expect(founders.requests[0].handle).toBe("sam");
    expect(founders.guide_seated).toBe(false);
    expect(founders.members.find((m: any) => m.handle === "jules").paid_seat).toBe(true);
    expect(founders.members.find((m: any) => m.handle === "pat").from_plan).toBe(true);

    // 4. Admin updates pod details and approves Sam's request, then makes Sam host.
    const updPod: any = await admin("polynet_update_pod", {
      pod: "founders-pod",
      purpose: "Weekly founder shipping circle",
      seats: 12,
    });
    expect(updPod.ok).toBe(true);

    const approveReq: any = await admin("polynet_decide_pod_request", {
      pod: "founders-pod",
      member: "sam",
      approve: true,
    });
    expect(approveReq.ok).toBe(true);
    expect(approveReq.value.result.status).toBe("approved");

    const hostRes: any = await owner("polynet_set_pod_host", {
      pod: "founders-pod",
      member: "sam",
      host: true,
    });
    expect(hostRes.ok).toBe(true);
    expect(hostRes.value.result.host).toBe(true);

    // 5. Removing PAID member (Jules) or PLAN member (Pat) fails closed BEFORE Yes/No card!
    const remPaid: any = await owner("polynet_remove_pod_members", {
      pod: "founders-pod",
      members: ["jules"],
    });
    expect(remPaid.ok).toBe(false);
    expect(remPaid.code).toBe("paid_pod_member_use_studio");

    const remPlan: any = await owner("polynet_remove_pod_members", {
      pod: "founders-pod",
      members: ["pat"],
    });
    expect(remPlan.ok).toBe(false);
    expect(remPlan.code).toBe("pod_seat_from_plan");

    // 6. Removing non-paying member (Sam) asks Yes/No first, then removes cleanly on Yes!
    const askRem: any = await owner(
      "polynet_remove_pod_members",
      { pod: "founders-pod", members: ["sam"] },
      { idempotencyKey: "rem-sam-pod" },
    );
    expect(askRem.ok).toBe(true);
    expect(askRem.value.status).toBe("waiting_for_person");
    expect(askRem.value.question).toContain('Remove Sam Member from the "Founders Pod" pod?');

    const doneRem: any = await owner(
      "polynet_remove_pod_members",
      { pod: "founders-pod", members: ["sam"] },
      { personSaidYes: true, idempotencyKey: "rem-sam-pod-yes" },
    );
    expect(doneRem.ok).toBe(true);
    expect(doneRem.value.result.removed).toHaveLength(1);

    // 7. Re-add Sam directly via polynet_add_pod_members.
    const reAdd: any = await admin("polynet_add_pod_members", {
      pod: "founders-pod",
      members: ["sam"],
    });
    expect(reAdd.ok).toBe(true);
    expect(reAdd.value.result.added).toHaveLength(1);

    // 8. Seating community AI in pod asks Yes/No first, then updates guide_seated on Yes!
    const askSeat: any = await owner(
      "polynet_set_pod_guide_seat",
      { pod: "founders-pod", seated: true },
      { idempotencyKey: "seat-guide-1" },
    );
    expect(askSeat.ok).toBe(true);
    expect(askSeat.value.status).toBe("waiting_for_person");
    expect(askSeat.value.question).toContain('Seat the community AI in the "Founders Pod" pod?');

    const doneSeat: any = await owner(
      "polynet_set_pod_guide_seat",
      { pod: "founders-pod", seated: true },
      { personSaidYes: true, idempotencyKey: "seat-guide-1-yes" },
    );
    expect(doneSeat.ok).toBe(true);
    expect(doneSeat.value.result).toMatchObject({ pod: "founders-pod", guide_seated: true });

    // 9. Owner can set themselves as pod host & requesting to join returns member immediately; duplicate remove_members fails before Yes/No!
    const ownerHost: any = await owner("polynet_set_pod_host", {
      pod: "founders-pod",
      member: "neil",
      host: true,
    });
    expect(ownerHost.ok).toBe(true);
    expect(ownerHost.value.result.host).toBe(true);

    const ownerReq: any = await owner("polynet_request_join_pod", { pod: "founders-pod" });
    expect(ownerReq.ok).toBe(true);
    expect(ownerReq.value.result.status).toBe("member");

    const dupRemove: any = await owner("polynet_remove_pod_members", {
      pod: "founders-pod",
      members: ["sam", "sam"],
    });
    expect(dupRemove.ok).toBe(false);
    expect(dupRemove.code).toBe("invalid_tool_args");

    // 10. End-to-end answerGuideQuestion for community.note.delete returns the right result line (never "Posted in #the channel as you.").
    const createdForAnswer: any = await owner("polynet_save_community_note", {
      title: "Delete Via Card",
      text: "Will be deleted via Yes/No card.",
    });
    expect(createdForAnswer.ok).toBe(true);
    const delSlug = createdForAnswer.value.result.slug;
    const askCard: any = await owner(
      "polynet_delete_community_note",
      { slug: delSlug },
      { idempotencyKey: "del-via-card-1" },
    );
    expect(askCard.ok).toBe(true);
    expect(askCard.value.status).toBe("waiting_for_person");
    const questions = await t.run((ctx) => ctx.db.query("communityGuideQuestions").collect());
    const delQ = questions.find((q) => String(q.question).includes("Delete Via Card"));
    expect(delQ).toBeTruthy();
    const answered: any = await t.withIdentity({ subject: "sub_owner" }).action(
      api.communityGuideQuestions.answerGuideQuestion,
      { communityId: w.communityId, questionId: delQ!._id, answer: "yes" },
    );
    expect(answered.status).toBe("done");
    expect(answered.line).toBe("The community note was deleted.");
  });

  test("builder/brief.md shows a clear paused notice when community downgraded from Chief of Staff or Guide is turned off", async () => {
    const tDowngraded = convexTest(schema, modules);
    const wDown = await seedWorld(tDowngraded, { planTier: "guide", agentEnabled: true });
    const ownerDown = makeDoor(tDowngraded, wDown, "owner", "external_mcp");
    const briefDown: any = await ownerDown("polynet_read", { path: `${ROOT}builder/brief.md` });
    expect(briefDown.ok).toBe(true);
    expect(briefDown.value.body).toContain("Daily Founder Briefs are currently paused because this community is not on the Chief of Staff plan.");
    expect(briefDown.value.body).toContain("2 new members joined.");

    const tOff = convexTest(schema, modules);
    const wOff = await seedWorld(tOff, { planTier: "chief_of_staff", agentEnabled: false });
    const ownerOff = makeDoor(tOff, wOff, "owner", "external_mcp");
    const briefOff: any = await ownerOff("polynet_read", { path: `${ROOT}builder/brief.md` });
    expect(briefOff.ok).toBe(true);
    expect(briefOff.value.body).toContain("Daily Founder Briefs are currently paused because the community Guide is turned off.");
  });

  test("owners & admins create pods via polynet_create_pod; members & moderators fail closed", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t);
    const owner = makeDoor(t, w, "owner", "external_mcp");
    const admin = makeDoor(t, w, "admin", "external_mcp");
    const mod = makeDoor(t, w, "mod", "external_mcp");
    const sam = makeDoor(t, w, "sam", "external_mcp");

    // Members and moderators fail closed.
    for (const nonBuilder of [mod, sam]) {
      const denied: any = await nonBuilder("polynet_create_pod", {
        name: "Unauthorized Pod",
        purpose: "Should fail",
      });
      expect(denied.ok).toBe(false);
    }

    // Owner creates a listed pod with purpose, highlights, and seat cap.
    const created: any = await owner("polynet_create_pod", {
      name: "Worldbuilders",
      purpose: "Crafting interactive community worlds.",
      what_you_get: ["Weekly build critiques", "Shared shaders"],
      visibility: "listed",
      seats: 25,
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(created.value.result).toMatchObject({
      pod: "worldbuilders",
      name: "Worldbuilders",
      pod_visibility: "listed",
      purpose: "Crafting interactive community worlds.",
      seats: 25,
    });

    // Duplicate name fails closed.
    const dup: any = await owner("polynet_create_pod", { name: "Worldbuilders" });
    expect(dup.ok).toBe(false);
    expect(dup.code).toBe("channel_name_taken");

    // Admin creates a hidden pod and is automatically seated inside it.
    const hidden: any = await admin("polynet_create_pod", {
      name: "Core Council",
      visibility: "hidden",
    });
    expect(hidden.ok).toBe(true);
    expect(hidden.value.result).toMatchObject({
      pod: "core-council",
      pod_visibility: "hidden",
    });

    const podsJson: any = await owner("polynet_read", { path: `${ROOT}builder/pods.json` });
    expect(podsJson.ok).toBe(true);
    const parsed = JSON.parse(podsJson.value.body);
    const worldbuilders = parsed.pods.find((p: any) => p.slug === "worldbuilders");
    const council = parsed.pods.find((p: any) => p.slug === "core-council");
    expect(worldbuilders).toMatchObject({ name: "Worldbuilders", visibility: "listed", seats: 25 });
    expect(council).toMatchObject({ name: "Core Council", visibility: "hidden" });
    expect(council.members.some((m: any) => m.handle === "ada")).toBe(true);
  });

  test("one private workshop series stays in the selected pod for all four dates, retries and reminders", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t);
    const owner = makeDoor(t, w, "owner", "external_mcp");
    const seat = await owner("polynet_add_pod_members", { pod: "secret-pod", members: ["sam"] });
    expect(seat.ok, JSON.stringify(seat)).toBe(true);
    const workshop = {
      pod: "secret-pod", title: "Offer workshop", timezone: "America/New_York",
      starts_at: "2027-01-06T12:00:00-05:00", ends_at: "2027-01-06T12:45:00-05:00",
      recurrence_frequency: "weekly", recurrence_interval: 1, recurrence_until: "2027-01-27T12:45:00-05:00",
      call_room_provider: "polynet",
    };
    const key = { idempotencyKey: "private-workshop" };
    const first: any = await owner("polynet_create_event", workshop, key);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const event = first.value.result.event;
    expect(event).toMatchObject({
      pod_slug: "secret-pod", pod_name: "Secret Pod", pod_channel_id: String(w.hiddenPodChannelId),
      visibility: "members", call_room_provider: "polynet", call_recording_enabled: false, call_visibility: "hosts_only",
    });
    expect((await owner("polynet_create_event", workshop, key)).ok).toBe(true);
    expect((await owner("polynet_create_event", { ...workshop, pod: "founders-pod" }, key)).ok).toBe(false);
    expect((await owner("polynet_update_event", { event: event.parent_event_id, title: "Changed" })).ok).toBe(false);
    const read = (subject: string) => t.withIdentity({ subject }).query(api.communityEvents.listCommunityEvents, {
      communityId: w.communityId, startIso: "2027-01-01T00:00:00Z", endIso: "2027-03-01T00:00:00Z", limit: 12,
    });
    const dates = await read("sub_sam");
    expect(dates.map((row: any) => [row.starts_at, row.ends_at])).toEqual(["06", "13", "20", "27"].map((day) =>
      [`2027-01-${day}T17:00:00.000Z`, `2027-01-${day}T17:45:00.000Z`]));
    expect(await read("sub_mod")).toEqual([]);
    for (const row of dates) {
      const batches = await t.query(internal.eventReminders.buildEventReminderBatchesInternal, {
        nowMs: Date.parse(row.starts_at!) - DAY_MS - 60_000, lookaheadMs: 120_000,
      });
      expect(batches.map((batch: any) => batch.recipientUserIds)).toEqual([[w.samId]]);
    }
  });

  test.each(["revoked", "plan lost", "cancelled", "muted", "retry", "title changed"] as const)(
    "pod reminders recheck the source between claim and dispatch (%s)", async (change) => {
      vi.stubEnv("ARX_PUBLIC_APP_URL", "https://example.org");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const t = convexTest(schema, modules);
      const w = await seedWorld(t);
      const now = Date.now();
      const owner = makeDoor(t, w, "owner", "external_mcp");
      await t.run(ctx => ctx.db.patch(w.samId, { email: "sam@example.org", emailVerifiedAt: now }));
      expect((await owner("polynet_add_pod_members", { pod: "secret-pod", members: ["sam"] })).ok).toBe(true);
      const start = now + DAY_MS + 60_000;
      const created = await owner("polynet_create_event", {
        title: "Private work", starts_at: new Date(start).toISOString(), timezone: "UTC", pod: "secret-pod",
      });
      expect(created.ok).toBe(true);
      const enqueue = () => t.action(internal.eventReminders.enqueueEventReminderEmailsInternal, { nowMs: now });
      expect(await enqueue()).toMatchObject({ enqueued: 1, recipients: 1 });
      expect(await enqueue()).toMatchObject({ deduped: 1 });
      const stored = () => t.run(ctx => ctx.db.query("emailOutbox").unique());
      expect(JSON.stringify(await stored())).not.toContain("Private work");
      const [job] = await t.mutation(internal.email.claimDueEmailOutboxBatchInternal, { nowMs: now });
      expect(job).toMatchObject({ recipientEmail: "sam@example.org", payload: { eventTitle: "Private work" } });
      const prepare = () => t.mutation(internal.email.prepareMentionEmailDispatchInternal,
        { outboxId: job!._id, attemptCount: job!.attemptCount });
      if (change === "retry" || change === "title changed") {
        const first = await prepare();
        expect(first?.payload).toMatchObject({ eventTitle: "Private work" });
        expect(JSON.stringify(await stored())).not.toContain("Private work");
        if (change === "retry") {
          expect(await prepare()).toEqual(first);
          return;
        }
      }
      await t.run(async ctx => {
        if (change === "muted") {
          await ctx.db.insert("communityMemberSettings", { communityId: w.communityId, userId: w.samId,
            muted: true, createdAt: now, updatedAt: now });
        } else if (change === "cancelled" || change === "title changed") {
          const event = await ctx.db.query("communityEvents").unique();
          await ctx.db.patch(event!._id, change === "cancelled" ? { status: "cancelled" } : { title: "Other" });
        } else {
          const seat = await ctx.db.query("communityChannelParticipants").withIndex("by_channel_principal", q =>
            q.eq("channelId", w.hiddenPodChannelId).eq("principalKey", `user:${w.samId}`)).unique();
          await ctx.db.patch(seat!._id, change === "revoked" ? { status: "revoked" } : { reasons: ["plan"] });
        }
      });
      expect(await prepare()).toBeNull();
      expect(await stored()).toMatchObject({ status: "suppressed", payload: {} });
      if (change !== "title changed") expect(await enqueue()).toMatchObject({ recipients: 0 });
    },
  );

  test("a mistaken or unauthorized pod never falls back to a community event", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t);
    const date = { title: "Private", starts_at: "2027-01-06T17:00:00Z", timezone: "UTC" };
    await t.run(async (ctx) => {
      await ctx.db.patch(w.hiddenPodChannelId, { status: "archived" });
      const pod = await ctx.db.query("communityPods").withIndex("by_community_channel", q =>
        q.eq("communityId", w.communityId).eq("channelId", w.listedPodChannelId)).unique();
      await ctx.db.delete(pod!._id);
    });
    for (const door of ["external_mcp", "community_agent_for_member"] as const) {
      const owner = makeDoor(t, w, "owner", door);
      for (const target of [{ pod: null }, { pod: "" }, { pod: " " }, { pod: "missing" }, { pod: "general" },
        { pod: "secret-pod" }, { pod: "founders-pod" }, { pod_slug: "vip-pod" }, { pod_channel_id: w.paidPodChannelId }]) {
        const result = await owner("polynet_create_event", { ...date, ...target });
        expect(result.ok, JSON.stringify({ target, result })).toBe(false);
      }
      const member = makeDoor(t, w, "sam", door);
      expect((await member("polynet_create_event", { ...date, pod: "vip-pod" })).ok).toBe(false);
    }
    expect(await t.run(ctx => ctx.db.query("communityEvents").collect())).toEqual([]);
  });

  test("polynet_create_event & polynet_update_event support Polynet Call Rooms on paid plans and fail closed on Free", async () => {
    const t = convexTest(schema, modules);
    const w = await seedWorld(t, { planTier: "guide", agentEnabled: true });
    const owner = makeDoor(t, w, "owner", "external_mcp");

    // 1. Funded Guide community can create an event directly as a recorded Polynet Room.
    const created: any = await owner("polynet_create_event", {
      title: "Eon City Town Hall",
      starts_at: "2026-12-18T17:00:00Z",
      ends_at: "2026-12-18T18:00:00Z",
      timezone: "UTC",
      call_room_provider: "polynet",
      call_recording_enabled: true,
      call_visibility: "members",
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(created.value.result.event).toMatchObject({
      title: "Eon City Town Hall",
      location_type: "online",
      location_label: "Polynet Room",
      call_room_provider: "polynet",
      call_recording_enabled: true,
      call_visibility: "members",
      url: null,
    });

    // 2. Upgrading a TBD event to call_room_provider: "polynet" promotes location_type to "online" automatically.
    const tbd: any = await owner("polynet_create_event", {
      title: "Design Critique",
      starts_at: "2026-12-19T17:00:00Z",
      timezone: "UTC",
      location_type: "tbd",
    });
    expect(tbd.ok).toBe(true);
    const upgraded: any = await owner("polynet_update_event", {
      event: tbd.value.result.event.parent_event_id,
      call_room_provider: "polynet",
      call_recording_enabled: false,
      call_visibility: "hosts_only",
    });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.value.result.event).toMatchObject({
      location_type: "online",
      location_label: "Polynet Room",
      call_room_provider: "polynet",
      call_recording_enabled: false,
      call_visibility: "hosts_only",
    });

    // 3. Unfunded Free community fails closed with call_room_plan_required.
    await t.run(async (ctx) => {
      const subs = await ctx.db.query("founderSubscriptions").collect();
      for (const s of subs) await ctx.db.delete(s._id);
      const ops = await ctx.db.query("operatorRoles").collect();
      for (const o of ops) await ctx.db.delete(o._id);
    });
    const blocked: any = await owner("polynet_create_event", {
      title: "Free Plan Room Attempt",
      starts_at: "2026-12-20T17:00:00Z",
      timezone: "UTC",
      call_room_provider: "polynet",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("call_room_plan_required");
  });
});
