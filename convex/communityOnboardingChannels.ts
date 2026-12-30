import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";

export const CHANNELS_SCAN_CAP = 50;

// The welcome, the ongoing Home suggestion and a confirmed introduction all
// use the same room. A read-only or private room cannot accept introductions.
export async function listMemberWritableChannels(
  ctx: QueryCtx,
  communityId: Id<"communities">,
): Promise<Array<{ id: Id<"communityChannels">; name: string; slug: string; systemRole?: string }>> {
  const channels = await ctx.db
    .query("communityChannels")
    .withIndex("by_community_access_status_position", (q) =>
      q
        .eq("communityId", communityId)
        .eq("accessMode", "all_members")
        .eq("status", "active"),
    )
    .take(CHANNELS_SCAN_CAP);

  return channels
    .filter((ch) => ch.postingPolicy === "members")
    .map((ch) => ({
      id: ch._id,
      name: String(ch.name ?? "general"),
      slug: String(ch.slug ?? ch.name ?? "general").trim().toLowerCase(),
      systemRole: ch.systemRole ? String(ch.systemRole) : undefined,
    }));
}

export async function resolveIntroChannel(
  ctx: QueryCtx,
  communityId: Id<"communities">,
  configIntroChannelId?: Id<"communityChannels">,
): Promise<{ id: Id<"communityChannels">; name: string } | null> {
  if (configIntroChannelId) {
    const configured = await ctx.db.get(configIntroChannelId);
    if (
      configured &&
      String(configured.communityId) === String(communityId) &&
      configured.status === "active" &&
      configured.accessMode === "all_members" &&
      configured.postingPolicy === "members"
    ) {
      return { id: configured._id, name: String(configured.name ?? "general") };
    }
  }

  const memberWritable = await listMemberWritableChannels(ctx, communityId);
  const introNamed = memberWritable.find(
    (ch) => ch.slug === "introductions" || ch.slug === "intro" || ch.slug === "welcome",
  );
  if (introNamed) {
    return { id: introNamed.id, name: introNamed.name };
  }
  const general = memberWritable.find((ch) => ch.systemRole === "general") ?? memberWritable[0];
  return general ? { id: general.id, name: general.name } : null;
}
