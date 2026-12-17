// One door (docs/specs/builder-modalities-v0.md): called where a member's
// access may have changed (`access.changed`) or a canonical member lifecycle
// outcome happened (`member.joined`, `member.activated`, `member.retained_30d`,
// `member.retained_90d`, `member.saved`, `member.churned`).
// Each of the community's connected apps with a webhook receives a signed
// Standard Webhooks event (delivered by convex/connectedApps.ts).
// Cheap when there is no such app: one indexed read on `connectedApps`.
// Kept in its own module so billing, lifecycle, and journey code can call it
// without dependency cycles.
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { communityIsActive } from "../shared/communityLifecycle";
import { resolveAcquisitionSource } from "../shared/distributionAttribution";
import { getActiveCommunityBlock } from "./communityCore";
import { extractCommunityAcquisitionAttributionFromRow } from "./distributionAttributionCore";

export const CONNECTED_APP_OUTCOME_EVENT_TYPES = [
  "member.joined",
  "member.activated",
  "member.retained_30d",
  "member.retained_90d",
  "member.saved",
  "member.churned",
] as const;

export type ConnectedAppOutcomeEventType = (typeof CONNECTED_APP_OUTCOME_EVENT_TYPES)[number];

export async function activeWebhookApps(ctx: QueryCtx, communityId: Id<"communities">) {
  const apps = await ctx.db.query("connectedApps").withIndex("by_community_active",
    q => q.eq("communityId", communityId).eq("revokedAt", undefined)).collect();
  return apps.filter(app => app.webhookUrl);
}

export async function notifyConnectedApps(ctx: any, communityId: any, userId: any) {
  const apps = await activeWebhookApps(ctx, communityId);
  if (!apps.length) return;
  const user = await ctx.db.get(userId) as any;
  const email = user?.emailVerifiedAt ? String(user.normalizedEmail ?? user.email ?? "").trim().toLowerCase() : "";
  if (!email) return;
  const nowMs = Date.now();
  for (const app of apps) {
    const deliveryId = await ctx.db.insert("connectedAppDeliveries", {
      appId: app.appId, communityId, eventId: `evt_${crypto.randomUUID().replace(/-/g, "")}`, type: "access.changed", email,
      status: "pending", attempts: 0, nextAttemptAt: nowMs, createdAt: nowMs, updatedAt: nowMs,
    });
    await ctx.scheduler.runAfter(0, internal.connectedApps.deliverConnectedAppWebhookInternal, { deliveryId });
  }
}

function buildWebhookAttributionPayload(row: any, hasDeDelivery: boolean): Record<string, string> {
  const extracted = extractCommunityAcquisitionAttributionFromRow(row);
  const resolved = resolveAcquisitionSource({
    anonymousId: extracted?.anonymousId,
    clickId: extracted?.clickId,
    hasDeDelivery,
    utmSource: extracted?.utmSource,
    utmMedium: extracted?.utmMedium,
    utmCampaign: extracted?.utmCampaign,
    utmContent: extracted?.utmContent,
    referrerHost: extracted?.referrerHost,
    referralCode: extracted?.referralCode,
  });
  return {
    source: resolved.source,
    source_label: resolved.label,
    ...(extracted?.anonymousId ? { anonymous_id: extracted.anonymousId } : {}),
    ...(extracted?.clickId ? { click_id: extracted.clickId } : {}),
    ...(extracted?.utmSource ? { utm_source: extracted.utmSource } : {}),
    ...(extracted?.utmMedium ? { utm_medium: extracted.utmMedium } : {}),
    ...(extracted?.utmCampaign ? { utm_campaign: extracted.utmCampaign } : {}),
    ...(extracted?.utmContent ? { utm_content: extracted.utmContent } : {}),
    ...(extracted?.referrerHost ? { referrer_host: extracted.referrerHost } : {}),
    ...(extracted?.referralCode ? { referral_code: extracted.referralCode } : {}),
  };
}

export async function notifyConnectedAppsMemberOutcome(args: {
  ctx: any;
  communityId: any;
  userId: any;
  type: ConnectedAppOutcomeEventType;
  dedupeKey: string;
  outcome?: Record<string, unknown>;
  occurredAtMs?: number;
}): Promise<{ enqueued: number }> {
  const cleanDedupeKey = String(args.dedupeKey ?? "").trim().slice(0, 192);
  if (!cleanDedupeKey) return { enqueued: 0 };

  const apps = await activeWebhookApps(args.ctx, args.communityId);
  if (!apps.length) return { enqueued: 0 };

  const [community, user, activeBlock] = await Promise.all([
    args.ctx.db.get(args.communityId) as Promise<any>,
    args.ctx.db.get(args.userId) as Promise<any>,
    args.type === "member.churned"
      ? Promise.resolve(null)
      : getActiveCommunityBlock({
          ctx: args.ctx,
          communityId: args.communityId,
          userId: args.userId,
        }),
  ]);
  if (!community || !communityIsActive(community)) return { enqueued: 0 };
  if (String(args.userId) === String(community.ownerId)) return { enqueued: 0 };
  if (activeBlock) return { enqueued: 0 };

  // Privacy & identity fail-closed guard: only emit for verified emails.
  const email = user?.emailVerifiedAt
    ? String(user.normalizedEmail ?? user.email ?? "").trim().toLowerCase()
    : "";
  if (!email) return { enqueued: 0 };

  const [membership, deDelivery] = await Promise.all([
    args.ctx.db
      .query("communityMemberships")
      .withIndex("by_community_user", (q: any) =>
        q.eq("communityId", args.communityId).eq("userId", args.userId),
      )
      .first(),
    args.ctx.db
      .query("distributionAttributionDeliveries")
      .withIndex("by_community_user", (q: any) =>
        q.eq("communityId", args.communityId).eq("userId", args.userId),
      )
      .first(),
  ]);

  let attributionRow: any = membership;
  if (!extractCommunityAcquisitionAttributionFromRow(attributionRow)) {
    const appGrants = await args.ctx.db
      .query("communityAppGrants")
      .withIndex("by_community_user", (q: any) =>
        q.eq("communityId", args.communityId).eq("userId", args.userId),
      )
      .collect();
    const grantWithAttribution = appGrants.find((g: any) =>
      Boolean(extractCommunityAcquisitionAttributionFromRow(g)),
    );
    if (grantWithAttribution) attributionRow = grantWithAttribution;
  }

  const attribution = buildWebhookAttributionPayload(attributionRow, Boolean(deDelivery));
  const communitySlug = String(community.slug ?? "").trim();
  const nowMs = Date.now();
  const occurredAtMs =
    typeof args.occurredAtMs === "number" && Number.isFinite(args.occurredAtMs)
      ? args.occurredAtMs
      : nowMs;
  const occurredAtIso = new Date(occurredAtMs).toISOString();

  let enqueued = 0;
  for (const app of apps) {
    const existingDelivery = await args.ctx.db
      .query("connectedAppDeliveries")
      .withIndex("by_app_dedupeKey", (q: any) =>
        q.eq("appId", app.appId).eq("dedupeKey", cleanDedupeKey),
      )
      .first();
    if (existingDelivery) continue;

    // Pairwise user_id is strictly scoped per (appId, communityId, userId).
    const identityRow = await args.ctx.db
      .query("connectedAppUserIdentities")
      .withIndex("by_app_user", (q: any) =>
        q.eq("appId", app.appId).eq("userId", args.userId),
      )
      .first();
    const pairwiseUserId =
      identityRow && String(identityRow.communityId) === String(args.communityId)
        ? String(identityRow.pairwiseUserId)
        : null;

    const payload = {
      type: args.type,
      occurred_at: occurredAtIso,
      data: {
        community_slug: communitySlug,
        email,
        ...(pairwiseUserId ? { user_id: pairwiseUserId } : {}),
        attribution,
        outcome: args.outcome ?? {},
      },
    };

    const deliveryId = await args.ctx.db.insert("connectedAppDeliveries", {
      appId: app.appId,
      communityId: args.communityId,
      eventId: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
      type: args.type,
      email,
      payloadJson: JSON.stringify(payload),
      dedupeKey: cleanDedupeKey,
      status: "pending",
      attempts: 0,
      nextAttemptAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    if (args.ctx.scheduler) {
      await args.ctx.scheduler.runAfter(0, internal.connectedApps.deliverConnectedAppWebhookInternal, {
        deliveryId,
      });
    }
    enqueued += 1;
  }
  return { enqueued };
}
