// Members and profiles for PolyNet for Mac: what Studio shows one member about
// another (communityMemberProfiles.ts), read by a sign-in whose consent said
// so. Everyone is named by membership and by the same app-specific ID as in
// channels. Never an account ID, an email address, another community, or
// anything only hosts see.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { LISTED_MEMBERSHIP_STATES, listedMembershipOf, loadMemberCard, loadMemberDetail } from "./communityMemberProfiles";
import { pairwiseMemberId, resolveDesktopRenewal, type ConnectedMemberActor } from "./connectedAppMemberAccess";
import { safeMemberUrl } from "./connectedAppMemberLearning";
import type { MemberPage } from "./connectedAppMemberPages";
import { canDirectMessageInCommunity } from "./directMessages";

const OWNER = "owner";
// The position after a first page that had room only for the owner.
const ROWS_FROM_START = "rows";
// People who left still have rows. A page may be short, or empty, instead of
// reading through all of them.
const MAX_ROWS_READ = 500;

type Person = { subjectId: Id<"users">; membership: Doc<"communityMemberships"> | null };

// Who a directory ID names now, if they are still listed here.
export async function findDirectoryMember(
  ctx: QueryCtx, community: Doc<"communities">, memberId: string,
): Promise<Person | null> {
  if (memberId === OWNER) return { subjectId: community.ownerId, membership: null };
  const id = ctx.db.normalizeId("communityMemberships", memberId);
  const membership = id && await ctx.db.get(id);
  // The owner is listed once, as the owner, even with a membership.
  if (!membership || membership.communityId !== community._id || membership.userId === community.ownerId) return null;
  const listed = await listedMembershipOf(ctx, community._id, membership.userId);
  return listed?._id === membership._id ? { subjectId: membership.userId, membership } : null;
}

export function memberDirectory(ctx: QueryCtx, actor: ConnectedMemberActor, community: Doc<"communities">) {
  const communityId = community._id, viewerId = actor.userId;

  async function load({ subjectId, membership }: Person) {
    const card = await loadMemberCard(ctx, { communityId, viewerId, subjectId, membership });
    const { row } = card;
    return { card, item: {
      member_id: row.membership_id ?? OWNER,
      user_id: await pairwiseMemberId(actor.appId, subjectId),
      name: row.name.includes("@") ? "Member" : row.name,
      role: row.role, you: row.you, working_on: row.working_on, here_now: row.here_now,
      avatar_url: safeMemberUrl(row.avatar_url),
      avatar_focus_x: row.avatar_focus_x, avatar_focus_y: row.avatar_focus_y, avatar_zoom: row.avatar_zoom,
    } };
  }

  return {
    // The owner, then everyone listed in the order they joined.
    async page(pagination: MemberPage) {
      const { limit, position } = pagination;
      const people: Person[] = position === null ? [{ subjectId: community.ownerId, membership: null }] : [];
      const numItems = limit - people.length;
      let next: string | null = ROWS_FROM_START;
      if (numItems > 0) {
        const rows = await ctx.db.query("communityMemberships")
          .withIndex("by_community_createdAt", q => q.eq("communityId", communityId))
          .filter(q => q.or(...LISTED_MEMBERSHIP_STATES.map(state => q.eq(q.field("state"), state))))
          .paginate({ numItems, cursor: position === ROWS_FROM_START ? null : position, maximumRowsRead: MAX_ROWS_READ });
        // Each row stands for a person only if it is their current one.
        const listed = await Promise.all(rows.page.map(row => findDirectoryMember(ctx, community, row._id)));
        people.push(...listed.filter(person => person !== null));
        next = rows.isDone ? null : rows.continueCursor;
      }
      return pagination.page((await Promise.all(people.map(load))).map(({ item }) => item), next);
    },
    async profile(memberId: string) {
      const person = await findDirectoryMember(ctx, community, memberId);
      if (!person) throw new ConvexError("resource_not_found");
      const { subjectId } = person;
      const { card, item } = await load(person);
      const { handle, ...detail } = await loadMemberDetail(ctx, { communityId, viewerId, subjectId, card });
      return {
        ...item, ...detail, handle: handle?.includes("@") ? null : handle,
        can_message: await canDirectMessageInCommunity(ctx, viewerId, subjectId, communityId),
      };
    },
  };
}

// The Mac Inbox names someone by the directory sign-in it found them in. The
// sign-in must be the same person's, still stand, and have disclosed Members.
// The app-specific ID must still be that member's, so an ID kept from before
// ownership moved never reaches the new owner.
export async function resolveDirectoryContact(
  ctx: QueryCtx, viewerId: Id<"users">, contact: { directoryId: string; memberId: string; pairwiseUserId: string },
) {
  const unavailable = { error: "directory_unavailable" } as const;
  const session = await ownDirectorySession(ctx, viewerId, contact.directoryId);
  const app = session && await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", session.appId)).unique();
  if (!session || !app) return unavailable;
  const current = await resolveDesktopRenewal(ctx, app, session);
  if (current.error !== undefined || !current.desktop || !current.desktopMembers) return unavailable;
  const person = await findDirectoryMember(ctx, current.community, contact.memberId);
  if (!person || await pairwiseMemberId(session.appId, person.subjectId) !== contact.pairwiseUserId) {
    return { error: "member_not_found" } as const;
  }
  return { targetId: person.subjectId, communityId: current.community._id };
}

// Identifies, never authorizes: the row may be revoked or expired.
export async function ownDirectorySession(ctx: QueryCtx, viewerId: Id<"users">, directoryId: string) {
  const id = ctx.db.normalizeId("connectedAppMemberSessions", directoryId);
  const session = id && await ctx.db.get(id);
  return session?.userId === viewerId && session.desktopMembers ? session : null;
}
