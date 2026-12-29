import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

// Address changes never transfer old invites to another community. Resolve by
// immutable ID in one hop even after several changes or a return to an old name.
// Consumers still check lifecycle, membership and pricing on the current row.
export async function communityAtAddress(ctx: Pick<QueryCtx, "db">, slug: string) {
  const current = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  if (current) return current;
  const alias = await ctx.db.query("communityAddressAliases").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  return alias ? await ctx.db.get(alias.communityId) : null;
}

export async function checkCommunityAddress(ctx: Pick<QueryCtx, "db">, slug: string, owner?: Id<"communities">) {
  const current = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  const alias = await ctx.db.query("communityAddressAliases").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  if ((current && current._id !== owner) || (alias && alias.communityId !== owner)) {
    throw new Error("community_slug_taken");
  }
}

// Called in the same transaction as the owner-authorized settings write.
export async function rememberCommunityAddress(ctx: Pick<MutationCtx, "db">, communityId: Id<"communities">, slug: string, now: number) {
  const alias = await ctx.db.query("communityAddressAliases").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  if (alias && alias.communityId !== communityId) throw new Error("community_slug_taken");
  if (!alias) await ctx.db.insert("communityAddressAliases", { communityId, slug, createdAt: now });
}
