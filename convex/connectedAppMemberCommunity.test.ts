import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { denied, fixture } from "../tests/connectedAppMemberTestHelper";
import { sha256Hex } from "./communityCheckoutBuyer";

const DAY = 86_400_000;
const iso = (at: number) => new Date(at).toISOString();
const write = "member:read member:write";
const redeem = api.communityCallRooms.redeemConnectedAppCallHandoff;
const fragment = (data: { join_url: string }) => new URL(data.join_url).hash.slice("#handoff=".length);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function ok(response: Promise<Response>) {
  const result = await response;
  const data = await result.json();
  expect(result.status, JSON.stringify(data)).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  return data;
}

async function setup() {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test/");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account");
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_APP_ID", "app");
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_API_TOKEN", "key");
  const f = await fixture();
  const { t, communityId, ownerId, app, member, mint, userId, membershipId } = f;
  const now = Math.floor(Date.now() / 1000) * 1000;
  const at = now + 60_000;
  const times = { createdAt: now, updatedAt: now };
  const event = {
    communityId, createdByUserId: ownerId, title: "Live", startsAt: at, endsAt: at + 3_600_000,
    timezone: "UTC", locationType: "online", visibility: "members", status: "live", callRoomProvider: "polynet",
    callVisibility: "hosts_only", ...times,
  } as const;
  const ids = await t.run(async ({ db }) => {
    const plan = await db.insert("operatorRoles", { userId: ownerId, role: "owner", active: true, ...times });
    async function pod(slug: string, position: number, visibility: "listed" | "hidden", price?: number) {
      const channelId = await db.insert("communityChannels", {
        communityId, slug, name: slug, position, accessMode: "restricted", postingPolicy: "members", status: "active", ...times,
      });
      const podId = await db.insert("communityPods", {
        communityId, channelId, visibility, purpose: "Learn", priceAmountBaseUnits: price, hostUserIds: [ownerId], ...times,
      });
      return { channelId, podId };
    }
    const listed = await pod("open", 0, "listed");
    const hidden = await pod("private", 1, "hidden");
    const paid = await pod("premium", 2, "listed", 500);
    const live = await db.insert("communityEvents", event);
    const podEvent = await db.insert("communityEvents", { ...event, podChannelId: hidden.channelId });
    const other = await db.insert("communities", {
      ownerId, name: "Other", slug: "other", visibility: "unlisted", entryPolicy: "open",
      inferenceFundingPolicy: "managed_required", ...times,
    });
    const foreign = await db.insert("communityEvents", { ...event, communityId: other });
    return { listed, hidden, paid, live, podEvent, foreign, plan };
  });
  const grant = (channelId = ids.hidden.channelId) => t.run(({ db }) => db.insert("communityChannelParticipants", {
    communityId, channelId, principalKey: "user:" + userId, membershipId, membershipActivationSequence: 1,
    status: "active", createdByUserId: ownerId, ...times,
  }));
  const token = await mint(member, app, write);
  function client(credential: string) {
    const headers = { authorization: "Bearer " + app.secret, "x-polynet-member-token": credential };
    const get = (path: string) => t.fetch("/apps/v1/member" + path, { headers });
    const post = (path: string, body: unknown, key = "key") => t.fetch("/apps/v1/member" + path, {
      method: "POST", headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    const join = (id = ids.live, key = "join", start = at) =>
      post("/events/" + id + "/call_room_join", { occurrence_starts_at: iso(start) }, key);
    return { get, post, join };
  }
  const detail = (id = ids.live, room = false, start = at) =>
    "/events/" + id + (room ? "/call_room" : "") + "?occurrence_starts_at=" + iso(start);
  return { ...f, ...ids, ...client(token), client, token, grant, event, at, times, detail };
}

test("pod directory and admission enforce payment, live seats, request status, and receipt scope", async () => {
  const { get, post, t, paid, grant, listed, hidden, ownerId, communityId, mint, client } = await setup();
  const first = await ok(get("/pods?limit=1"));
  const pod = { slug: "open", name: "open", purpose: "Learn", inside: false, admission: "request", request_status: null };
  expect(first.items).toEqual([pod]);
  expect(await ok(get("/pods/open"))).toEqual(pod);
  expect((await ok(get("/pods?cursor=" + first.next_cursor))).items).toEqual([{ ...pod, slug: "premium", name: "premium", admission: "paid" }]);
  const request = "/pods/open/request_join";
  await denied(await client(await mint()).post(request, {}), "insufficient_scope", 403);
  for (const key of ["", "x".repeat(129), "é"]) await denied(await post(request, {}, key), "invalid_idempotency_key", 400);
  await denied(await post(request, { role: "manager" }), "invalid_request", 400);
  const pending = { status: "pending", pod: { ...pod, request_status: "pending" } };
  expect(await ok(post(request, {}))).toEqual(pending);
  expect(await ok(post(request, {}))).toEqual(pending);
  expect(await ok(get("/pods/open"))).toEqual(pending.pod);
  expect(await t.run(({ db }) => db.query("communityPodRequests").collect())).toHaveLength(1);
  const premium = "/pods/premium/request_join";
  await denied(await post(premium, {}), "idempotency_key_conflict", 409);
  const payment = await post(premium, {}, "paid");
  expect(payment.status).toBe(409);
  expect((await payment.json()).error).toEqual({ code: "pod_payment_required", message: expect.any(String),
    request_id: expect.stringMatching(/^req_/), admission_url: "https://polynet.test/c/club/pods/premium" });
  await grant(paid.channelId);
  expect(await ok(post(premium, {}, "paid"))).toMatchObject({ status: "member", pod: { inside: true, admission: "member" } });
  await t.run(async ({ db }) => {
    await db.patch(listed.podId, { visibility: "hidden" });
    await db.patch(hidden.podId, { visibility: "listed", seats: 1 });
    await db.insert("communityChannelParticipants", {
      channelId: hidden.channelId, communityId, principalKey: "user:" + ownerId, status: "active",
      createdByUserId: ownerId, createdAt: 1, updatedAt: 1,
    });
  });
  await denied(await post(request, {}), "resource_not_found", 404);
  expect(await ok(post("/pods/private/request_join", {}, "wait"))).toMatchObject({ status: "waitlist", pod: { request_status: "waitlist" } });
});

test("hidden pods and calls require a current activation and live plan even for owners or admins", async () => {
  const { t, owner, communityId, mint, client, app, grant, hidden, membershipId, podEvent, foreign, detail, times, ...asMember } = await setup();
  await t.run(({ db }) => db.patch(membershipId, { role: "admin" }));
  const checkHidden = async (as: ReturnType<typeof client>) => {
    for (const path of ["/pods/private", detail(podEvent), detail(podEvent, true), detail(foreign), detail(foreign, true)]) {
      await denied(await as.get(path), "resource_not_found", 404);
    }
    await denied(await as.post("/pods/private/request_join", {}, "private"), "resource_not_found", 404);
    await denied(await as.join(podEvent), "resource_not_found", 404);
    await denied(await as.join(foreign), "resource_not_found", 404);
    expect((await ok(as.get("/events"))).items).toHaveLength(1);
    expect((await ok(as.get("/pods"))).items).toHaveLength(2);
  };
  await checkHidden(client(await mint(owner, app, write)));
  const seat = await grant();
  await t.run(({ db }) => db.patch(seat, { membershipActivationSequence: 0 }));
  await checkHidden(asMember);
  const tier = await t.run(async ({ db }) => {
    await db.patch(seat, { membershipActivationSequence: 1, reasons: ["plan"] });
    return db.insert("communityTiers", { communityId, key: "member", name: "Basic", grants: [], rank: 0,
      podChannelIds: [hidden.channelId], ...times });
  });
  expect(await ok(asMember.get("/pods/private"))).toMatchObject({ inside: true, admission: "member" });
  expect(await ok(asMember.get(detail(podEvent)))).toMatchObject({ pod_slug: "private" });
  expect((await ok(asMember.get("/events"))).items).toHaveLength(2);
  expect((await ok(asMember.get("/pods"))).items).toHaveLength(3);
  await t.run(({ db }) => db.patch(tier, { podChannelIds: [] }));
  await checkHidden(asMember);
});

test("offset windows include ongoing events, expand series, skip cancellations, and bind cursors to filters", async () => {
  const { t, event, at, get, post, live, detail } = await setup();
  const series = await t.run(async ({ db }) => {
    await db.insert("communityEvents", { ...event, startsAt: at - DAY, endsAt: at, title: "Ongoing" });
    await db.insert("communityEvents", { ...event, startsAt: at + 31 * DAY, endsAt: undefined });
    return db.insert("communityEvents", {
      ...event, title: "Repeat", recurrenceFrequency: "daily", recurrenceUntil: at + 2 * DAY, callRoomProvider: "external",
      url: "https://example.org", cancelledOccurrences: [{ startsAt: at + DAY, cancelledAt: at }],
    });
  });
  const all = (await ok(get("/events"))).items;
  expect(all).toHaveLength(4);
  expect(all[0].title).toBe("Ongoing");
  expect(all.find((item: any) => item.event_id === series).is_recurring_instance).toBe(false);
  const later = await ok(get("/events?from=" + iso(at + 2 * DAY) + "&to=" + iso(at + 3 * DAY)));
  expect(later.items).toEqual([all[3]]);
  expect(all[3]).toEqual({ event_id: series, is_recurring_instance: true, title: "Repeat", description_md: null, starts_at: iso(at + 2 * DAY),
    ends_at: iso(event.endsAt + 2 * DAY), timezone: "UTC", provider: "external", external_url: "https://example.org", pod_slug: null });
  expect(await ok(get(detail(series, false, at + 2 * DAY).replace("Z", "%2B00:00")))).toEqual(all[3]);
  const page = await ok(get("/events?limit=2"));
  expect(page.items).toEqual(all.slice(0, 2));
  expect((await ok(get("/events?cursor=" + page.next_cursor))).items).toEqual(all.slice(2));
  await denied(await get("/events?from=" + iso(at) + "&cursor=" + page.next_cursor), "invalid_cursor", 400);
  expect((await ok(get("/events?from=" + iso(at) + "&to=" + iso(at + 90 * DAY)))).items).toHaveLength(4);
  for (const query of ["from=2026-01-01", "from=2026-01-01T12:00:00", "to=2026-02-30T10:00:00Z",
    "from=" + iso(at) + "&to=" + iso(at), "from=" + iso(at) + "&to=" + iso(at + 90 * DAY + 1),
    "to=bad", "from=" + iso(at) + "&from=" + iso(at), "occurrence_starts_at=" + iso(at)]) {
    await denied(await get("/events?" + query), "invalid_request", 400);
  }
  for (const suffix of ["", "/call_room"]) await denied(await get("/events/" + live + suffix), "invalid_request", 400);
  await denied(await post("/events/" + live + "/call_room_join", { occurrence_starts_at: iso(at), is_host: true }), "invalid_request", 400);
  for (const date of [at + 1, at + DAY, at + 3 * DAY]) {
    await denied(await get(detail(series, false, date)), "resource_not_found", 404);
    await denied(await get(detail(series, true, date)), "resource_not_found", 404);
  }
});

test("delegated owners get the participant window, plan and capacity checks, never host access", async () => {
  const { t, mint, client, owner, app, live, event, detail, plan, at, communityId, userId, times } = await setup();
  const { join, get } = client(await mint(owner, app, write));
  await denied(await client(await mint()).join(), "insufficient_scope", 403);
  const blocked = async (reason: string, start = at) => {
    expect(await ok(get(detail(live, true, start)))).toMatchObject({ can_join_now: false, blocked_reason: reason });
    const response = await join(live, "blocked", start);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({ code: "call_room_unavailable", message: expect.any(String),
      request_id: expect.stringMatching(/^req_/), blocked_reason: reason });
  };
  await t.run(({ db }) => db.patch(live, { startsAt: at + DAY, endsAt: event.endsAt + DAY }));
  await blocked("too_early", at + DAY);
  await t.run(({ db }) => db.patch(live, { startsAt: at - DAY, endsAt: event.endsAt - DAY }));
  await blocked("ended", at - DAY);
  await t.run(({ db }) => db.patch(live, { ...event, callRoomProvider: "external" }));
  await blocked("not_polynet_room");
  await t.run(async ({ db }) => {
    await db.patch(live, event);
    await db.patch(plan, { active: false });
  });
  await blocked("plan_required");
  await t.run(({ db }) => db.patch(plan, { active: true }));
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_API_TOKEN", "");
  await blocked("not_configured");
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_API_TOKEN", "key");
  const room = await t.run(({ db }) => db.insert("communityCallRooms", {
    ...times, communityId, scopeKey: "community:" + communityId, eventId: live, occurrenceStartsAt: at,
    provider: "cloudflare_realtimekit", providerMeetingId: "meeting", status: "ended", transcribeOnEnd: false, recordOnStart: false,
    createdByUserId: userId, attendedUserIds: [userId], startedAt: Date.now(), estimatedParticipantMinutes: 25_000,
  }));
  await blocked("monthly_limit_reached");
  await t.run(({ db }) => db.patch(room, { attendedUserIds: Array(100).fill(userId) }));
  await blocked("room_full");
  expect(await t.run(({ db }) => db.query("connectedAppCallHandoffs").collect())).toEqual([]);
});

test("receipt replay rotates the digest, and only the matching signed-in owner can redeem once as participant", async () => {
  const { t, mint, client, owner, member, app, live, at, communityId, detail } = await setup();
  const { join, get } = client(await mint(owner, app, write));
  expect(await ok(get(detail(live, true)))).toEqual({
    can_join_now: true, blocked_reason: null, recording: true, transcription: true, call_visibility: "hosts_only",
  });
  const first = await ok(join());
  const next = await ok(join());
  expect(next).toEqual({ join_url: expect.stringMatching(/^https:\/\/polynet\.test\/c\/club\/call#handoff=pch_[a-f0-9]{64}$/),
    expires_at: expect.any(String), role: "participant" });
  const args = { communitySlug: "club", handoffToken: fragment(next) };
  expect(fragment(first)).not.toBe(args.handoffToken);
  const handoff = await t.run(({ db }) => db.query("connectedAppCallHandoffs").unique());
  expect(handoff?.tokenHash).toBe(await sha256Hex(args.handoffToken));
  expect(Date.parse(next.expires_at)).toBe(handoff!.createdAt + 60_000);
  const provider = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/meetings")) return Response.json({ data: { id: "meeting" } });
    expect(url.endsWith("/meetings/meeting/participants")).toBe(true);
    expect(JSON.parse(String(init.body)).preset_name).toBe("group_call_participant");
    return Response.json({ data: { token: "secret-provider-credential" } });
  });
  vi.stubGlobal("fetch", provider);
  await expect(t.action(redeem, args)).rejects.toThrow("call_handoff_invalid");
  await expect(owner.action(redeem, { ...args, handoffToken: fragment(first) })).rejects.toThrow("call_handoff_invalid");
  await expect(owner.action(redeem, { ...args, communitySlug: "other" })).rejects.toThrow("call_handoff_invalid");
  await expect(member.action(redeem, args)).rejects.toThrow("call_handoff_invalid");
  expect(provider).not.toHaveBeenCalled();
  const results = await Promise.allSettled([owner.action(redeem, args), owner.action(redeem, args)]);
  expect(results.filter(result => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: {
    community_id: communityId, event_id: live, occurrence_starts_at_ms: at, auth_token: "secret-provider-credential",
    meeting_id: "meeting", title: "Live", is_host: false, transcribe_on_end: true, record_on_start: false,
    call_visibility: "hosts_only", guide_name: "Guide",
  } }]);
  expect(provider).toHaveBeenCalledTimes(2);
  await expect(owner.action(redeem, args)).rejects.toThrow("call_handoff_invalid");
  const saved = await t.run(async ({ db }) => ({
    receipts: await db.query("polynetCanonicalOperationReceipts").collect(),
    handoffs: await db.query("connectedAppCallHandoffs").collect(),
  }));
  expect(saved.receipts).toHaveLength(1);
  expect(saved.handoffs[0].redeemedAt).toBeTypeOf("number");
  expect(JSON.stringify(saved)).not.toMatch(/pch_|#handoff|auth_token|secret-provider-credential/);
});

test("redemption rechecks live access, plan, cancellation and the underlying session before provider work", async () => {
  const { t, grant, join, podEvent, at, member, plan, revoke, token } = await setup();
  const seat = await grant();
  const args = { communitySlug: "club", handoffToken: fragment(await ok(join(podEvent))) };
  const provider = vi.fn();
  vi.stubGlobal("fetch", provider);
  await t.run(({ db }) => db.patch(seat, { status: "revoked" }));
  await expect(member.action(redeem, args)).rejects.toThrow("community_event_not_found");
  await t.run(async ({ db }) => {
    await db.patch(seat, { status: "active" });
    await db.patch(podEvent, { cancelledOccurrences: [{ startsAt: at, cancelledAt: at }] });
  });
  await expect(member.action(redeem, args)).rejects.toThrow("community_event_not_found");
  await denied(await join(podEvent), "resource_not_found", 404);
  await t.run(async ({ db }) => {
    await db.patch(podEvent, { cancelledOccurrences: [] });
    await db.patch(plan, { active: false });
  });
  await expect(member.action(redeem, args)).rejects.toThrow("call_room_plan_required");
  expect((await (await join(podEvent)).json()).error.blocked_reason).toBe("plan_required");
  await t.run(({ db }) => db.patch(plan, { active: true }));
  await revoke(token);
  await expect(member.action(redeem, args)).rejects.toThrow("call_handoff_invalid");
  expect(provider).not.toHaveBeenCalled();
});

test("expiry is exclusive and cleanup removes only expired handoffs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, join, member, live } = await setup();
  const first = await ok(join());
  vi.setSystemTime(Date.parse(first.expires_at) - 1);
  await ok(join(live, "new"));
  vi.setSystemTime(Date.parse(first.expires_at));
  await expect(member.action(redeem, { communitySlug: "club", handoffToken: fragment(first) })).rejects.toThrow("call_handoff_invalid");
  expect(await t.mutation(internal.communityCallRooms.purgeExpiredConnectedAppCallHandoffsInternal, {})).toBe(1);
  expect(await t.run(({ db }) => db.query("connectedAppCallHandoffs").collect())).toHaveLength(1);
});

test("an unexpired link cannot outlive the session, its write scope, or its app generation", async () => {
  const { join, member, t } = await setup();
  const args = { communitySlug: "club", handoffToken: fragment(await ok(join())) };
  const session = await t.run(({ db }) => db.query("connectedAppMemberSessions").unique());
  const provider = vi.fn();
  vi.stubGlobal("fetch", provider);
  for (const change of [
    { expiresAt: Date.now() }, { expiresAt: session!.expiresAt, scopes: ["member:read" as const] },
    { scopes: session!.scopes, appGeneration: session!.appGeneration + 1 },
  ]) {
    await t.run(({ db }) => db.patch(session!._id, change));
    await expect(member.action(redeem, args)).rejects.toThrow("call_handoff_invalid");
  }
  expect(provider).not.toHaveBeenCalled();
});
