// The desktop grant shares the normal connected-app authorization
// checks. Only the HTTP handler ever sees the actual credentials.
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { DESKTOP_ORIGIN } from "../shared/connectedAppMemberScopes";
import {
  allowsBrowserOrigin, DESKTOP_SIGN_IN_SECONDS,
  PUBLIC_MEMBER_SESSION_SECONDS, resolveDesktopRenewal,
} from "./connectedAppMemberAccess";

type Rotation = {
  appId: string;
  origin: string;
  refreshHash: string;
  nextRefreshHash: string;
  memberTokenHash: string;
};

export async function rotateDesktopSession(ctx: MutationCtx, args: Rotation) {
  const invalid = { error: "invalid_grant" } as const;
  if (args.origin !== DESKTOP_ORIGIN ||
      ![args.refreshHash, args.nextRefreshHash, args.memberTokenHash].every(h => /^[a-f0-9]{64}$/.test(h))) return invalid;
  const refresh = await ctx.db.query("connectedAppDesktopRefreshTokens")
    .withIndex("by_tokenHash", q => q.eq("tokenHash", args.refreshHash)).unique();
  const now = Date.now();
  if (!refresh || refresh.expiresAt <= now) return invalid;
  const session = await ctx.db.get(refresh.sessionId);
  if (!session || session.desktopTokenIssuedAt === undefined || session.appId !== args.appId ||
      session.revokedAt !== undefined || refresh.expiresAt !== session.expiresAt) return invalid;
  const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", args.appId)).unique();
  if (!app || !allowsBrowserOrigin(app, args.origin)) return invalid;
  if (refresh.usedAt !== undefined) {
    // Two holders of a single-use credential cannot be distinguished. End
    // this sign-in, including its newest bearer. Other devices are untouched.
    await ctx.db.patch(session._id, { revokedAt: now, revokedReason: "access_ended" });
    return invalid;
  }
  const current = await resolveDesktopRenewal(ctx, app, session);
  if (current.error) {
    await ctx.db.patch(session._id, { revokedAt: now, revokedReason: "access_ended" });
    return current.error === "member_access_denied" ? { error: "access_denied" } as const : invalid;
  }
  // One replacement in the last hour of each four-hour window at most.
  // Keep a bounded history even if a client mistakenly refreshes in a loop.
  const earliest = session.desktopTokenIssuedAt + (PUBLIC_MEMBER_SESSION_SECONDS - 3600) * 1000;
  if (now < earliest) return { error: "too_early", retryAfter: Math.ceil((earliest - now) / 1000) } as const;
  const remaining = Math.floor((session.expiresAt - now) / 1000);
  if (remaining <= 0) return invalid;
  await ctx.db.patch(refresh._id, { usedAt: now });
  await ctx.db.insert("connectedAppDesktopRefreshTokens", {
    sessionId: session._id, tokenHash: args.nextRefreshHash, expiresAt: session.expiresAt,
  });
  await ctx.db.patch(session._id, { tokenHash: args.memberTokenHash, desktopTokenIssuedAt: now });
  return {
    user: { id: current.actor.pairwiseUserId },
    community: { slug: current.community.slug },
    scope: current.actor.scopes.join(" "),
    ...(session.desktopPostingId ? { posting_id: session.desktopPostingId } : {}),
    ...(session.desktopReadSyncId ? { read_sync_id: session.desktopReadSyncId } : {}),
    ...(session.desktopMembers ? { directory_id: String(session._id) } : {}),
    ...(session.desktopMedia ? { media_id: String(session._id) } : {}),
    expires_in: Math.min(PUBLIC_MEMBER_SESSION_SECONDS, remaining),
    refresh_expires_in: remaining,
  };
}

// Settings can stop a lost Mac without requiring that Mac to be online.
// Do not expose account identifiers, refresh hashes, or community content.
export async function listDesktopSignIns(ctx: QueryCtx, args: { authSubject?: string; cursor?: string }) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
  const now = Date.now();
  const rows = await ctx.db.query("connectedAppMemberSessions")
    .withIndex("by_user_desktop", q => q.eq("userId", userId).eq("revokedAt", undefined)
      .gt("desktopTokenIssuedAt", now - DESKTOP_SIGN_IN_SECONDS * 1000))
    .order("desc").filter(q => q.gt(q.field("expiresAt"), now))
    .paginate({ cursor: args.cursor ?? null, numItems: 25 });
  const signIns = await Promise.all(rows.page.map(async row => {
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", row.appId)).unique();
    return {
      id: row._id, app: app?.name ?? "Desktop app",
      ...(row.desktopPostingId ? { posting: true } : {}),
      ...(row.desktopReadSyncId ? { readSync: true } : {}),
      ...(row.desktopMembers ? { members: true } : {}),
      ...(row.desktopMedia ? { media: true } : {}),
      community: (await ctx.db.get(row.communityId))?.name ?? "Community",
      createdAt: row.createdAt, expiresAt: row.expiresAt,
    };
  }));
  return { signIns, next: rows.isDone ? null : rows.continueCursor };
}

export async function revokeDesktopSignIn(
  ctx: MutationCtx, args: { authSubject?: string; sessionId: Id<"connectedAppMemberSessions"> },
) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
  const row = await ctx.db.get(args.sessionId);
  if (row && row.userId === userId && row.desktopTokenIssuedAt !== undefined && row.revokedAt === undefined) {
    await ctx.db.patch(row._id, { revokedAt: Date.now(), revokedReason: "user_revoked" });
  }
  return null;
}
