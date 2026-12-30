import { v } from "convex/values";
import { communityOffers } from "./communityOffers";
import { heldTiers } from "./communityHeldTiers";
import { internalMutation } from "./_generated/server";
import { communityIsActive } from "../shared/communityLifecycle";
import { communitySubscriptionBlocksCheckout } from "./communitySubscriptionLifecycle";
import {
  deriveCommunityFunnelAction,
  derivePublicCommunityAdmissionProjection,
  type CommunityFunnelAction,
} from "../shared/communityJoinPolicy";
import { buildCommunityFunnelPrimaryActionView, deriveCommunityFunnelUiMode, type CommunityCheckoutResult } from "../shared/communityFunnelUi";
import {
  type CommunityLike,
  type CommunityMembershipLike,
  hasActiveAppGrant,
  mapCommunityAccessRow,
  mapCommunityResourceModuleRow,
  pickMostRelevantCommunityMembership,
  resolveCommunityBrandingFields,
  resolveCommunityEntryPolicy,
} from "./communityCore";
import { joinPublicCommunityInternal, rejoinsOnAppPurchase } from "./communityPublic";
import { loadAccountSetupStatusForUserId } from "./accountSetupCore";
import { accountSetupBlocksJoining } from "../shared/accountSetup";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import { PRIVACY_AI_DATA_POLICY_DOCUMENT, TERMS_OF_SERVICE_DOCUMENT, legalDocumentPublicUrl } from "../shared/legalDocuments";
import { attachCommunityCheckoutToUser, sha256Hex } from "./communityCheckoutBuyer";
import { resolveCheckoutSessionFinalization } from "./communityCommerce";
import { communityResourceIsMemberVisiblePage, communityResourceModuleIsMemberLive } from "../shared/communityResourceVisibility";

// Joining, as the community's landing page shows and runs it (/c/<slug>,
// convex/communityLanding.ts): the same projections as Studio
// (shared/communityJoinPolicy.ts, shared/communityFunnelUi.ts) and the same
// cores: Studio's join decision (joinPublicCommunityInternal), its cancel, and
// its paid checkout, finalization and claim. Access to a paid community comes
// only from the provider's verified webhook, never from Stripe's redirect back.

// The doorstep's "What you get": the courses members see (live ones, in the
// founder's order), each with its lesson count, bounded so a signed-out read
// stays cheap. A course with more lessons than the scan shows the scan's count.
const DOORSTEP_COURSES = 6;
const DOORSTEP_MODULE_SCAN = 50;
const DOORSTEP_LESSON_SCAN = 200;

// A course's first paragraph as plain text, for one line under its title.
export function doorstepSummary(markdown: unknown): string | null {
  const first = String(markdown ?? "").split(/\n\s*\n/).map((part) => part.trim()).find(Boolean) ?? "";
  const plain = first
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[#>\s-]+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  if (plain.length <= 180) return plain;
  const cut = plain.slice(0, 180);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 120)).trim()}…`;
}

export async function doorstepCourses(ctx: any, communityId: any, memberLinks = false) {
  const modules = await ctx.db.query("communityResourceModules")
    .withIndex("by_community_sortOrder", (q: any) => q.eq("communityId", communityId))
    .take(DOORSTEP_MODULE_SCAN);
  const courses = [];
  for (const module of modules) {
    if (courses.length >= DOORSTEP_COURSES) break;
    if (!communityResourceModuleIsMemberLive(module)) continue;
    const live = new Set([String(module._id)]);
    const rows = await ctx.db.query("communityResources")
      .withIndex("by_community_module", (q: any) => q.eq("communityId", communityId).eq("moduleId", module._id))
      .take(DOORSTEP_LESSON_SCAN);
    const lessons = rows.filter((row: any) => communityResourceIsMemberVisiblePage(row, live)).length;
    if (!lessons) continue;
    // Resolve only the covers of courses already included in the public catalog.
    const { banner_url, banner_focus_x, banner_focus_y, banner_zoom } = await mapCommunityResourceModuleRow(ctx, module);
    courses.push({
      ...(memberLinks && { module_id: String(module._id) }),
      title: String(module.name ?? "").trim().slice(0, 120) || "Course",
      summary: doorstepSummary(module.descriptionMd), lessons,
      ...(banner_url?.startsWith("https://") ? { banner_url, banner_focus_x, banner_focus_y, banner_zoom } : {}),
    });
  }
  return courses;
}

// Who runs it, by the name they go by.
async function doorstepHost(ctx: any, ownerId: any): Promise<{ name: string } | null> {
  if (!ownerId) return null;
  const user: any = await ctx.db.get(ownerId);
  if (!user) return null;
  const detail: any = await ctx.db.query("userProfileDetails").withIndex("by_user", (q: any) => q.eq("userId", ownerId)).first();
  const name = String(detail?.displayName ?? user.displayName ?? "").trim().slice(0, 80);
  return name ? { name } : null;
}

export type CommunityAppJoinViewerState = "member" | "pending" | "denied" | "blocked" | "visitor";

export async function communityAppJoinProjection(ctx: any, community: CommunityLike, userId: any | null) {
  const policyGate: CommunityFunnelAction = deriveCommunityFunnelAction({ entry_policy: resolveCommunityEntryPolicy(community) });
  // One door: someone who left while the community's app still reports their
  // purchase is offered Join, not a second payment (joinPublicCommunityInternal).
  const rejoinOnApp = userId && policyGate !== "join"
    ? rejoinsOnAppPurchase(
      pickMostRelevantCommunityMembership((await ctx.db.query("communityMemberships")
        .withIndex("by_community_user", (q: any) => q.eq("communityId", community._id).eq("userId", userId)).collect()) as CommunityMembershipLike[]),
      await hasActiveAppGrant(ctx, community._id, userId))
    : false;
  const gate: CommunityFunnelAction = rejoinOnApp ? "join" : policyGate;
  let viewer: null | {
    state: CommunityAppJoinViewerState;
    can_request_again: boolean;
    reapply_at: string | null;
    setup_required: boolean;
    has_paid_subscription?: boolean;
    can_upgrade_direct?: boolean;
  } = null;
  let admission = derivePublicCommunityAdmissionProjection({ access: null });
  if (userId) {
    const memberships = (await ctx.db
      .query("communityMemberships")
      .withIndex("by_community_user", (q: any) => q.eq("communityId", community._id).eq("userId", userId))
      .collect()) as CommunityMembershipLike[];
    const relevantMembership = pickMostRelevantCommunityMembership(memberships);
    const access = await mapCommunityAccessRow({ ctx, community, membership: relevantMembership, userId });
    admission = derivePublicCommunityAdmissionProjection({ access });
    const setup = await loadAccountSetupStatusForUserId(ctx, userId);
    const subscriptions = await ctx.db
      .query("communitySubscriptions")
      .withIndex("by_community_user", (q: any) => q.eq("communityId", community._id).eq("userId", userId))
      .collect();
    const hasPaidSubscription = subscriptions.some((row: any) => row.source === "stripe" && communitySubscriptionBlocksCheckout(row));
    // A request (or a manager's reapproval, after a removal) counts unless the
    // community now sells a plan: a community that went paid shows checkout.
    const approvalGate = gate !== "checkout";
    const state: CommunityAppJoinViewerState = access.is_blocked
      ? "blocked"
      : admission.canEnterCommunity
        ? "member"
        : approvalGate && admission.approvalPending
          ? "pending"
          : approvalGate && admission.approvalDenied
            ? "denied"
            : "visitor";
    const entryPolicy = resolveCommunityEntryPolicy(community);
    const isOwner = Boolean(community.ownerId && String(community.ownerId) === String(userId));
    const accessSource = String((relevantMembership as any)?.accessSource ?? "");
    const canUpgradeDirect =
      state === "member" &&
      !community.paidJoinsClosed &&
      !isOwner &&
      !hasPaidSubscription &&
      accessSource !== "app_grant" &&
      entryPolicy !== "paid_subscription";
    viewer = {
      state,
      can_request_again: admission.canRequestAgain,
      reapply_at: admission.approvalReapplyAtIso,
      setup_required: accountSetupBlocksJoining(setup),
      has_paid_subscription: hasPaidSubscription,
      can_upgrade_direct: canUpgradeDirect,
    };
  }
  const offers = await communityOffers(ctx, community, gate, { viewer, userId });
  const privateDoor = community.exclusiveCheckout;
  const held = privateDoor && userId && viewer?.state === "member" && viewer.has_paid_subscription
    ? await heldTiers(ctx, community._id, userId, "polynet") : null;
  const purchased = held?.tiers.find(tier => tier.key === privateDoor?.tierKey);
  const pod = purchased?.podChannelIds[0] && await ctx.db.get(purchased.podChannelIds[0]);
  const podSlug = pod?.communityId === community._id && pod.accessMode === "restricted" && pod.status === "active" ? pod.slug : null;
  // Studio's own button wording for this state (and each plan's price).
  const mode = deriveCommunityFunnelUiMode({
    canEnterCommunity: admission.canEnterCommunity,
    canJoinWithCheckout: gate === "checkout",
    canJoinWithApproval: gate === "request_access",
    canJoinForFree: gate === "join",
  });
  const action = buildCommunityFunnelPrimaryActionView({
    mode, plan: offers.primary, approvalPending: admission.approvalPending,
    approvalDenied: admission.approvalDenied, canRequestAgain: admission.canRequestAgain,
  });
  const [branding, courses, host] = await Promise.all([
    resolveCommunityBrandingFields(ctx, community),
    doorstepCourses(ctx, community._id, Boolean(purchased)),
    doorstepHost(ctx, (community as any).ownerId),
  ]);
  // The owner's sales sections were removed (Nov 13, with custom sites): the
  // join page shows the community, its plans and Join. Stored copy is kept.
  const page = null;
  const legalOrigin = (() => { try { return readCanonicalPublicAppOrigin(); } catch { return null; } })();
  const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
  return {
    community: {
      id: String(community._id),
      slug: String(community.slug ?? ""),
      name: text(community.name, 120) ?? String(community.slug ?? ""),
      one_liner: text((community as any).oneLiner, 500),
      about: text((community as any).about, 4000),
      member_count: Math.max(0, Math.floor(Number((community as any).activeMemberCount) || 0)),
      avatar_url: branding.avatar_url ?? null,
      avatar_focus_x: branding.avatar_focus_x,
      avatar_focus_y: branding.avatar_focus_y,
      avatar_zoom: branding.avatar_zoom,
      banner_url: branding.banner_url ?? null,
      banner_focus_x: branding.banner_focus_x,
      banner_focus_y: branding.banner_focus_y,
      banner_zoom: branding.banner_zoom,
      host,
      courses,
      // The sales sections the owner filled in (empty ones don't show).
      page,
    },
    gate,
    ...(privateDoor && { app_checkout: true }),
    ...(community.paidJoinsClosed && { paid_joins_closed: true }),
    ...(purchased && { member_start: { plan: purchased.name, pod_slug: podSlug } }),
    ...(offers.resume && { resume_checkout: true }),
    available: communityIsActive(community) && community.pendingLaunchMonthlyCents == null,
    action_label: action.label,
    plans: offers.plans,
    viewer,
    // Join's click accepts these (acceptCommunityJoin records it); the page links them.
    terms_url: legalOrigin ? legalDocumentPublicUrl(TERMS_OF_SERVICE_DOCUMENT, legalOrigin) : null,
    privacy_url: legalOrigin ? legalDocumentPublicUrl(PRIVACY_AI_DATA_POLICY_DOCUMENT, legalOrigin) : null,
  };
}

// Back from Stripe on the twin: Studio's finalization, a read of what Stripe's
// verified notice recorded (never the redirect); the notice itself granted the
// membership. Only the buyer's own checkout for this community; anything else
// reads as none at all.
export const finishCommunityAppCheckoutInternal = internalMutation({
  args: { userId: v.id("users"), communityId: v.id("communities"), sessionId: v.string(), buyerSecret: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CommunityCheckoutResult> => {
    const row = await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first();
    if (!row || row.mode !== "community_join" || String(row.communityId) !== String(args.communityId)) {
      return { status: "not_found" };
    }
    // Paid before signing in: this browser's secret (only the edge sends it,
    // from the buyer's HttpOnly cookie) makes it this member's.
    if (!row.ownerUserId && args.buyerSecret && row.buyerSecretHash
      && (await sha256Hex(args.buyerSecret)) === row.buyerSecretHash) {
      await attachCommunityCheckoutToUser(ctx, row.sessionId, args.userId, Date.now());
    }
    const current = await ctx.db.get(row._id);
    if (String(current?.ownerUserId ?? "") !== String(args.userId)) return { status: "not_found" };
    // Only the owner may see a confirmed refund. Other holds can still be
    // settling, so never describe them as unpaid or promise a refund.
    if (current?.communityHold === "refunded") return { status: "refunded" };
    const finalization = await resolveCheckoutSessionFinalization(ctx, args.userId, args.sessionId);
    if (finalization.status === "pending") return { status: "pending" };
    if (finalization.status === "succeeded") return { status: "joined" };
    if (finalization.message === "checkout_session_inactive" || current?.communityHold) return { status: "inactive" };
    if (finalization.message === "checkout_session_expired") return { status: "expired" };
    return { status: "not_found" };
  },
});
