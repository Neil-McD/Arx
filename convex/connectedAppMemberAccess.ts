import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { communityIsActive } from "../shared/communityLifecycle";
import { DESKTOP_CALLBACK, DESKTOP_GUIDE_SCOPE, DESKTOP_ORIGIN, DESKTOP_POSTING_SCOPE, parseConnectedAppScopes, type ConnectedAppMemberScope } from "../shared/connectedAppMemberScopes";
import { budgetTakesFor } from "../shared/operationCatalog";
import { sha256Hex } from "./communityCheckoutBuyer";
import { takeAccessBudgets } from "./accessBudgets";
import { loadAccountSetupStatusForUserId } from "./accountSetupCore";
import { readCanonicalCommunityAgentContext } from "./communityAgentContext";
import { getActiveCommunityBlock, getUniqueCommunityMembershipByPair, communityMembershipRowIsActive } from "./communityCore";
import { resolveMemberGrants } from "./communityTiers";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";

export const PUBLIC_MEMBER_SESSION_SECONDS = 4 * 60 * 60;
export const MEMBER_SESSION_SECONDS = 8 * 60 * 60;
export const DESKTOP_SIGN_IN_SECONDS = 30 * 24 * 60 * 60;

// The loopback address identifies a registered callback, not a trusted
// device. PKCE, explicit consent and the stored binding are still required.
export function allowsDesktopGrant(
  app: Doc<"connectedApps">, redirect: string, scopes: readonly string[], posting = false,
) {
  return allowsBrowserOrigin(app, DESKTOP_ORIGIN) && redirect === DESKTOP_CALLBACK &&
    scopes.join(" ") === (posting ? DESKTOP_POSTING_SCOPE : "member:read");
}

// A public registration at the loopback address alone is never sufficient.
export function allowsDesktopGuide(app: Doc<"connectedApps">, redirect: string, scopes: readonly string[]) {
  return app.officialMac === true && allowsBrowserOrigin(app, DESKTOP_ORIGIN) &&
    app.allowedOrigins?.length === 1 && app.redirectUrls?.length === 1 && app.redirectUrls[0] === DESKTOP_CALLBACK &&
    redirect === DESKTOP_CALLBACK && scopes.join(" ") === DESKTOP_GUIDE_SCOPE;
}

// Zero is a valid legacy seat. An inexact number cannot identify which
// activation approved a write, even if two stored values happen to compare equal.
export function validApprovalSeat(binding: {
  ownerAtIssue: boolean; membershipId?: string; membershipActivationSequence?: number;
}) {
  if (binding.membershipId === undefined) return binding.ownerAtIssue && binding.membershipActivationSequence === undefined;
  const activation = binding.membershipActivationSequence;
  return activation !== undefined && Number.isSafeInteger(activation) && activation >= 0;
}

export function memberSessionSeconds(kind?: "public" | "confidential") {
  return kind === "public" ? PUBLIC_MEMBER_SESSION_SECONDS : MEMBER_SESSION_SECONDS;
}

export function allowsBrowserOrigin(app: Doc<"connectedApps"> | null, origin: string) {
  return !!origin && origin !== "*" && origin !== "null" && app?.clientKind === "public" &&
    app.revokedAt === undefined && app.allowedOrigins?.includes(origin) === true;
}

export type ConnectedMemberActor = {
  desktopGuide?: true;
  appId: string;
  sessionId: Id<"connectedAppMemberSessions">;
  communityId: Id<"communities">;
  userId: Id<"users">;
  pairwiseUserId: string;
  scopes: readonly ConnectedAppMemberScope[];
  principalKind: "community_app";
  lens: "member_site";
  isManager: false;
};

export async function pairwiseMemberId(appId: string, userId: string) {
  return "pusr_" + (await sha256Hex(`${appId}:${userId}`)).slice(0, 32);
}

export const memberCredentialArgs = {
  memberTokenHash: v.string(), appSecretHash: v.optional(v.string()), origin: v.optional(v.string()),
};
export type Credentials = { appSecretHash?: string; origin?: string; memberTokenHash: string };

// Shared by consent, redemption and every authenticated operation. Ownership
// permits entry without inventing a seat or inheriting administrative grants.
export async function connectedMemberBinding(
  ctx: QueryCtx, community: Doc<"communities">, userId: Id<"users">,
) {
  const communityId = community._id;
  const [membership, block] = await Promise.all([
    getUniqueCommunityMembershipByPair({ ctx, communityId, userId }),
    getActiveCommunityBlock({ ctx, communityId, userId }),
  ]);
  if (block || !communityIsActive(community)) return null;
  const ownerAtIssue = community.ownerId === userId;
  const seat = membership && communityMembershipRowIsActive(membership) ? membership : null;
  if (!ownerAtIssue && !seat) return null;
  const access = seat
    ? await resolveMemberGrants(ctx, communityId, userId)
    : { allowed: true, tier: null, grants: ["community"] };
  if (!access.allowed) return null;
  return {
    access,
    binding: {
      ownerAtIssue,
      memberGeneration: (seat ? seat.connectedAppGeneration : community.ownerConnectedAppGeneration) ?? 0,
      communityLifecycleGeneration: community.lifecycleGeneration ?? 0,
      ...(seat ? { membershipId: seat._id, membershipActivationSequence: seat.activationSequence ?? 0 } : {}),
    },
  };
}

export async function resolveConnectedMemberActor(
  ctx: QueryCtx, credentials: Credentials, required: readonly ConnectedAppMemberScope[], readSync = false,
) {
  const session = await ctx.db.query("connectedAppMemberSessions")
    .withIndex("by_tokenHash", q => q.eq("tokenHash", credentials.memberTokenHash)).unique();
  const { origin, appSecretHash } = credentials;
  if (origin !== undefined) {
    if (appSecretHash !== undefined || session?.clientKind !== "public") return { error: "member_session_invalid" } as const;
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", session.appId)).unique();
    if (!allowsBrowserOrigin(app, origin)) return { error: "member_session_invalid" } as const;
    return resolveConnectedMemberSession(ctx, app, session, required, readSync);
  }
  const app = appSecretHash ? await ctx.db.query("connectedApps")
    .withIndex("by_secretHash", q => q.eq("secretHash", appSecretHash)).unique() : null;
  if (!app || app.clientKind === "public" || app.revokedAt !== undefined) return { error: "app_secret_invalid" } as const;
  return resolveConnectedMemberSession(ctx, app, session, required);
}

// A first-party handoff identifies a session by row id. Apply the same live
// authority checks as a bearer request without reconstructing either secret.
export async function resolveConnectedMemberSession(
  ctx: QueryCtx, app: Doc<"connectedApps"> | null, session: Doc<"connectedAppMemberSessions"> | null,
  required: readonly ConnectedAppMemberScope[], readSync = false,
) {
  return resolveBinding(ctx, app, session, required, "bearer", readSync);
}

// Whether the sign-in itself still stands, whatever the age of its bearer. Used
// to renew it after matching a one-use refresh hash, and to check the one a
// person's own Mac Inbox names. Neither may outlive the original consent.
export async function resolveDesktopRenewal(
  ctx: QueryCtx, app: Doc<"connectedApps">, session: Doc<"connectedAppMemberSessions">,
) {
  return resolveBinding(ctx, app, session, ["member:read"], "renewal");
}

async function resolveBinding(
  ctx: QueryCtx, app: Doc<"connectedApps"> | null, session: Doc<"connectedAppMemberSessions"> | null,
  required: readonly ConnectedAppMemberScope[], use: "bearer" | "renewal", readSync = false,
) {
  if (!app || app.revokedAt !== undefined || !session || session.appId !== app.appId || session.communityId !== app.communityId ||
      (session.clientKind ?? "confidential") !== (app.clientKind ?? "confidential") ||
      (app.clientKind === "public" && !allowsBrowserOrigin(app, new URL(session.redirectUri).origin)) ||
      session.revokedAt !== undefined || session.appGeneration !== (app.memberSessionGeneration ?? 0) ||
      !app.redirectUrls?.includes(session.redirectUri)) {
    return { error: "member_session_invalid" } as const;
  }
  const now = Date.now();
  const issued = session.desktopTokenIssuedAt;
  if (session.desktopGuide && (issued !== undefined || !validApprovalSeat(session) ||
      !allowsDesktopGuide(app, session.redirectUri, session.scopes))) return { error: "member_session_invalid" } as const;
  for (const approval of [session.desktopPostingId, session.desktopReadSyncId]) {
    if (approval !== undefined && (!approval || issued === undefined || !validApprovalSeat(session))) {
      return { error: "member_session_invalid" } as const;
    }
  }
  if ((session.desktopMembers || session.desktopMedia) && (issued === undefined || !validApprovalSeat(session))) return { error: "member_session_invalid" } as const;
  if (issued !== undefined && (!allowsDesktopGrant(app, session.redirectUri, session.scopes, !!session.desktopPostingId) ||
      issued < session.createdAt || issued > now)) return { error: "member_session_invalid" } as const;
  if (use === "renewal" && issued === undefined) return { error: "member_session_invalid" } as const;
  if (session.expiresAt <= now ||
      (issued !== undefined && session.createdAt + DESKTOP_SIGN_IN_SECONDS * 1000 <= now) ||
      (use === "bearer" && (issued ?? session.createdAt) + memberSessionSeconds(session.clientKind) * 1000 <= now)) {
    return { error: "member_session_expired" } as const;
  }
  // Marking a channel read is the one write a read-sync approval stands in
  // for. The caller still has to match the approval and the exact channel.
  const held = (scope: ConnectedAppMemberScope) => session.scopes.includes(scope) ||
    (readSync && scope === "member:write" && session.desktopReadSyncId !== undefined);
  if (!parseConnectedAppScopes(session.scopes.join(" ")) || !required.every(held)) {
    return { error: "insufficient_scope" } as const;
  }
  const { userId, communityId, pairwiseUserId, appId, scopes } = session;
  const [community, user, identity] = await Promise.all([
    ctx.db.get(communityId), ctx.db.get(userId),
    ctx.db.query("connectedAppUserIdentities").withIndex("by_app_pairwiseUserId",
      q => q.eq("appId", appId).eq("pairwiseUserId", pairwiseUserId)).unique(),
  ]);
  if (identity?.userId !== userId || identity.communityId !== communityId) {
    return { error: "member_session_invalid" } as const;
  }
  if (!community || !user?.email?.trim() || !user.emailVerifiedAt ||
      !(await loadAccountSetupStatusForUserId(ctx, userId)).completed) {
    return { error: "member_access_denied" } as const;
  }
  const current = await connectedMemberBinding(ctx, community, userId);
  if (!current) return { error: "member_access_denied" } as const;
  const { binding, access } = current;
  if (session.communityLifecycleGeneration !== binding.communityLifecycleGeneration ||
      session.ownerAtIssue !== binding.ownerAtIssue || session.memberGeneration !== binding.memberGeneration ||
      session.membershipId !== binding.membershipId ||
      session.membershipActivationSequence !== binding.membershipActivationSequence) {
    return { error: "member_session_invalid" } as const;
  }
  const actor: ConnectedMemberActor = {
    ...(session.desktopGuide ? { desktopGuide: true } : {}),
    appId, sessionId: session._id, userId, communityId, pairwiseUserId, scopes,
    principalKind: "community_app", lens: "member_site", isManager: false,
  };
  return {
    actor, community, user, access, app,
    desktop: allowsDesktopGrant(app, session.redirectUri, session.scopes, !!session.desktopPostingId),
    desktopPostingId: session.desktopPostingId, desktopReadSyncId: session.desktopReadSyncId,
    desktopMembers: session.desktopMembers === true, desktopMedia: session.desktopMedia === true,
  };
}

async function projectConnectedMemberMe(
  ctx: QueryCtx,
  resolved: Extract<Awaited<ReturnType<typeof resolveConnectedMemberActor>>, { actor: unknown }>,
) {
  const { actor, community, user, access } = resolved;
  const [profile, guide, funding] = await Promise.all([
    resolveUserProfileDisplayProjection(ctx, actor.userId),
    readCanonicalCommunityAgentContext(ctx, actor.communityId),
    resolveCommunityInferenceFundingAdmission(ctx, actor.communityId),
  ]);
  return { data: {
    user: {
      id: actor.pairwiseUserId,
      name: profile?.display_name ?? (user.displayName?.trim() || null),
      avatar_url: profile?.avatar_url ?? null,
    },
    community: { slug: community.slug, name: community.name },
    access, scopes: actor.scopes,
    guide: { available: Boolean(guide?.agentEnabled && funding.ok), name: guide?.agentDisplayName ?? "Guide" },
  }, appId: actor.appId };
}

export async function connectedMemberMeRead(ctx: QueryCtx, credentials: Credentials) {
  const resolved = await resolveConnectedMemberActor(ctx, credentials, ["member:read"]);
  if (resolved.error) return resolved;
  return projectConnectedMemberMe(ctx, resolved);
}

export async function connectedMemberMe(ctx: MutationCtx, credentials: Credentials) {
  const resolved = await resolveConnectedMemberActor(ctx, credentials, ["member:read"]);
  if (resolved.error) return resolved;
  const { actor } = resolved;
  const budget = await takeAccessBudgets(ctx, {
    userId: actor.userId, connectedAppId: actor.appId,
    takes: budgetTakesFor({ ownAi: false, connectedApp: true, toolName: "polynet_read" }),
  });
  if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs } as const;
  return projectConnectedMemberMe(ctx, resolved);
}
