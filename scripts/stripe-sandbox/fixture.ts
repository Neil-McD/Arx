import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { convexTest } from "convex-test";
import { vi } from "vitest";
import type Stripe from "stripe";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import schema from "../../convex/schema";
import { buildStripeConnectAccountSnapshot } from "../../convex/stripeConnectAccountCore";
import { PLATFORM_LEGAL_DOCUMENTS } from "../../shared/legalDocuments";
import type { Sandbox, listen } from "./provider";

const modules = import.meta.glob(["../../convex/**/*.ts", "!../../convex/**/*.test.ts"]);
export const slug = "polynet-sandbox-proof";

export async function setup(sandbox: Sandbox, listener: Awaited<ReturnType<typeof listen>>) {
  const { stripe, seller, opts, key } = sandbox;
  vi.stubEnv("STRIPE_SECRET_KEY", key);
  vi.stubEnv("STRIPE_CONNECT_WEBHOOK_SECRET", listener.secret);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_local_unconnected_" + randomUUID());
  vi.stubEnv("ARX_PUBLIC_APP_URL", listener.origin);
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", randomUUID());
  const t = convexTest(schema, modules);
  const now = Date.now();
  const run = randomUUID().slice(0, 12);
  const email = "polynet-" + run + "@example.com";
  const memberId = await t.run(async ctx => {
    const founder = await ctx.db.insert("users", {
      authSubject: "host", email: "host@example.com", normalizedEmail: "host@example.com",
      displayName: "Host", handle: "host", normalizedHandle: "host",
      emailVerifiedAt: now, createdAt: now, updatedAt: now,
    });
    await ctx.db.insert("userProfileDetails", {
      userId: founder, displayName: "Host", avatarUrl: "https://example.com/test.png", createdAt: now, updatedAt: now,
    });
    for (const doc of PLATFORM_LEGAL_DOCUMENTS) await ctx.db.insert("legalAcceptances", {
      userId: founder, documentKey: doc.key, documentVersion: doc.version, acceptedAt: now,
      source: "test", createdAt: now,
    });
    const state = buildStripeConnectAccountSnapshot(seller, { readyAtMs: now });
    await ctx.db.insert("userStripeConnectAccounts", {
      userId: founder, ...state, country: state.country ?? undefined,
      serviceAgreement: state.serviceAgreement ?? undefined,
      requirementsDisabledReason: state.requirementsDisabledReason ?? undefined, createdAt: now, updatedAt: now,
    });
    return ctx.db.insert("users", {
      authSubject: "member", email, normalizedEmail: email, emailVerifiedAt: now,
      handle: "member", normalizedHandle: "member", displayName: "Member", createdAt: now, updatedAt: now,
    });
  });
  const founder = t.withIdentity({ subject: "host" });
  const member = t.withIdentity({ subject: "member" });
  const created = await founder.mutation(api.communityLifecycle.createCommunity, {
    name: "Polynet sandbox proof", slug, launch: { monthlyCents: 2950, listed: false, about: "Test only" },
  });
  const communityId = created.id as Id<"communities">;
  const app = await founder.mutation(api.connectedApps.registerConnectedApp, {
    name: "Sandbox app", communityId, appUrl: "https://example.com/sandbox",
  });
  const bill = async () => (await member.query(api.communityMemberBilling.listMySubscriptions, {}))[0];
  async function access(allowed: boolean, at?: number) {
    if (at != null) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
    }
    try {
      const connected = await t.query(internal.connectedApps.accessForEmailInternal, { communityId, email });
      const chat = await member.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug: slug });
      assert.equal(connected.allowed, allowed, "connected app access");
      assert.equal(chat?.can_read_chat, allowed, "community chat access");
    } finally { if (at != null) vi.useRealTimers(); }
  }
  const handled: string[] = [];
  const eventIds = new Set<string>();
  async function deliver<Type extends Stripe.Event.Type>(type: Type, matches: (obj: Extract<Stripe.Event, {type: Type}>["data"]["object"]) => boolean, replay = false) {
    const packet = await listener.wait(type, obj => matches(obj as never));
    eventIds.add(packet.event.id);
    for (let n = 0; n < (replay ? 2 : 1); n++) {
      const response = await t.fetch("/billing/stripe_webhook", {
        method: "POST", body: packet.body,
        headers: { "stripe-signature": packet.signature, "content-type": "application/json" },
      });
      const result = await response.json();
      assert(response.status === 200 && result.ok, "Webhook " + type + " rejected: " + (result.code || response.status));
      handled.push(type + (n ? " (duplicate)" : ""));
    }
  }
  const start = async (customer?: string) => {
    if (customer) await t.mutation(internal.communityCommerce.attachCommunityStripeCustomerInternal, {
      userId: memberId, providerAccountId: seller.id, providerCustomerId: customer, email,
    });
    const args = { communitySlug: slug, billingPeriod: "monthly" as const, appId: app.app_id };
    const entry = customer
      ? await member.action(api.communityLanding.startCommunityLandingCheckout, { ...args, authSubject: "member" })
      : await (async () => {
          const r = await t.fetch("/runtime/landing/guest-checkout", {
            method: "POST", headers: { "content-type": "application/json", "x-arx-auth-bridge-secret": process.env.ARX_AUTH_BRIDGE_SECRET! },
            body: JSON.stringify({ ...args, visitorHash: "a".repeat(64) }),
          });
          const data = await r.json();
          assert(r.ok && data.buyer_secret, "Guest checkout failed: " + data.code);
          return data;
        })();
    const row = await t.run(ctx => ctx.db.query("checkoutSessions").withIndex("by_sessionId", q => q.eq("sessionId", entry.session_id)).unique());
    assert(row && row.providerCheckoutSessionId && row.providerAccountId === seller.id);
    const session = await stripe.checkout.sessions.retrieve(row.providerCheckoutSessionId, {}, opts);
    assert(!session.livemode && session.id.startsWith("cs_test_") && session.client_reference_id === row.sessionId);
    assert.equal(session.currency, "usd");
    assert.equal(session.amount_total, 2950);
    assert(session.success_url === listener.origin + "/c/" + slug + "?checkout=" + row.sessionId + "&app=" + app.app_id);
    const finish = () => member.action(api.communityLanding.finishCommunityLandingCheckout, {
      communitySlug: slug, sessionId: row.sessionId, authSubject: "member",
      ...(entry.buyer_secret ? { buyerSecret: entry.buyer_secret } : {}),
    });
    return { session, finish };
  };
  return { t, member, memberId, founder, communityId, email, run, bill, access, deliver, handled, eventIds, start };
}
export type Fixture = Awaited<ReturnType<typeof setup>>;
