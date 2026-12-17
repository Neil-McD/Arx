// Community-owned agentic characters (Slice 2.1).
//
// Characters are named personas of a community's single agent identity:
// - One community authority, one funding/quota allowance, one member tool ceiling.
// - Builders (owners/admins) define characters via MCP (`polynet_save_character`)
//   and inspect them at `/communities/<slug>/builder/characters.json`.
// - Members see only active characters' public fields (`slug`, `name`, `role`,
//   `bio`, `avatar_url`, `location`). The member API omits the instructions field.
//   Instructions enter the model prompt, so builders should keep secrets out.
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requireCommunityManager } from "./communityCore";
import { safeMemberUrl } from "./connectedAppMemberLearning";
import {
  MAX_COMMUNITY_CHARACTERS, MAX_COMMUNITY_CHARACTER_ROWS, MAX_CHARACTER_POSITION, normalizeCharacterSlug, parseCharacterSave,
} from "../shared/communityCharacters";

export type MemberCharacterView = {
  slug: string;
  name: string;
  role: string;
  bio: string | null;
  avatar_url: string | null;
  location: string | null;
};

export type BuilderCharacterView = MemberCharacterView & {
  instructions: string;
  active: boolean;
  position: number;
  updated_at: string;
};

function toMemberCharacterView(row: Doc<"communityCharacters">): MemberCharacterView {
  return {
    slug: row.slug,
    name: row.name,
    role: row.role,
    bio: row.bio ?? null,
    avatar_url: safeMemberUrl(row.avatarUrl ?? null),
    location: row.location ?? null,
  };
}

function toBuilderCharacterView(row: Doc<"communityCharacters">): BuilderCharacterView {
  return {
    ...toMemberCharacterView(row),
    instructions: row.instructions,
    active: row.active,
    position: row.position,
    updated_at: new Date(row.updatedAt).toISOString(),
  };
}

function charactersByActivity(ctx: QueryCtx, communityId: Id<"communities">, active: boolean) {
  return ctx.db.query("communityCharacters").withIndex("by_community_active_position",
    q => q.eq("communityId", communityId).eq("active", active));
}

export async function listActiveCharactersForMember(
  ctx: QueryCtx,
  communityId: Id<"communities">,
): Promise<MemberCharacterView[]> {
  const rows = await charactersByActivity(ctx, communityId, true).take(MAX_COMMUNITY_CHARACTERS);
  return rows.map(toMemberCharacterView);
}

export async function resolveActiveCharacterForMember(
  ctx: QueryCtx,
  communityId: Id<"communities">,
  slug: string,
  characterId?: Id<"communityCharacters">,
): Promise<Doc<"communityCharacters"> | null> {
  // Stored identities survive a slug change. Never fall through to a different
  // character that may have taken the original slug.
  if (characterId) {
    const row = await ctx.db.get(characterId);
    return row?.communityId === communityId && row.active ? row : null;
  }
  const normalized = normalizeCharacterSlug(slug);
  if (!normalized) return null;
  const row = await ctx.db
    .query("communityCharacters")
    .withIndex("by_community_slug", (q) => q.eq("communityId", communityId).eq("slug", normalized))
    .unique();
  return row && row.active ? row : null;
}

export const listCharactersForTrustedManagerInternal = internalQuery({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const community = await ctx.db.get(args.communityId);
    if (!community) throw new ConvexError("community_not_found");
    // Legacy communities may already exceed the insert cap. Always show the active cast.
    const [active, archived] = await Promise.all([
      charactersByActivity(ctx, args.communityId, true).take(MAX_COMMUNITY_CHARACTERS),
      charactersByActivity(ctx, args.communityId, false).take(MAX_COMMUNITY_CHARACTER_ROWS + 1),
    ]);
    const available = MAX_COMMUNITY_CHARACTER_ROWS - active.length;
    const sorted = [...active, ...archived.slice(0, available)].sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
    return {
      community_slug: community.slug,
      max_active_characters: MAX_COMMUNITY_CHARACTERS,
      active_count: active.length,
      archived_truncated: archived.length > available,
      characters: sorted.map(toBuilderCharacterView),
    };
  },
});

export const applyCharacterOperationForTrustedManagerInternal = internalMutation({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    operation: v.string(),
    input: v.any(),
  },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const raw = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
      ? args.input
      : {}) as Record<string, unknown>;

    if (args.operation === "community.character.delete") {
      const slug = normalizeCharacterSlug(raw.slug);
      if (!slug) throw new ConvexError("invalid_character_slug");
      const row = await ctx.db.query("communityCharacters")
        .withIndex("by_community_slug", q => q.eq("communityId", args.communityId).eq("slug", slug)).unique();
      if (!row) throw new ConvexError("character_not_found");
      if (row.active) throw new ConvexError("character_active");
      await ctx.db.delete(row._id);
      return { action: "deleted", slug };
    }
    if (args.operation !== "community.character.save") throw new ConvexError("operation_not_found");

    const input = parseCharacterSave(raw);
    if (input.error) throw new ConvexError(input.error);
    const { name, role, instructions, slug, bio, location, avatarUrl } = input;
    if (avatarUrl && !safeMemberUrl(avatarUrl)) throw new ConvexError("invalid_character_input");

    const existing = await ctx.db
      .query("communityCharacters")
      .withIndex("by_community_slug", (q) => q.eq("communityId", args.communityId).eq("slug", slug))
      .unique();

    if (existing && raw.slug === undefined) throw new ConvexError("character_slug_exists");
    const active = input.active ?? existing?.active ?? true;
    if (active && !existing?.active) {
      const rows = await charactersByActivity(ctx, args.communityId, true).take(MAX_COMMUNITY_CHARACTERS);
      if (rows.length >= MAX_COMMUNITY_CHARACTERS) throw new ConvexError("character_limit_reached");
    }

    let nextPosition = input.position ?? existing?.position ?? 0;
    if (!existing) {
      const rows = await ctx.db.query("communityCharacters")
        .withIndex("by_community", q => q.eq("communityId", args.communityId)).take(MAX_COMMUNITY_CHARACTER_ROWS);
      if (rows.length >= MAX_COMMUNITY_CHARACTER_ROWS) throw new ConvexError("character_row_limit_reached");
      nextPosition = input.position ?? Math.min(MAX_CHARACTER_POSITION, (rows[rows.length - 1]?.position ?? -1) + 1);
    }
    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        name,
        role,
        bio: "bio" in raw ? bio : existing.bio,
        instructions,
        avatarUrl: "avatar_url" in raw ? avatarUrl : existing.avatarUrl,
        location: "location" in raw ? location : existing.location,
        active,
        position: nextPosition,
        updatedByUserId: args.userId,
        updatedAt: now,
      });
      const updated = (await ctx.db.get(existing._id))!;
      return {
        action: "updated" as const,
        character: toBuilderCharacterView(updated),
      };
    }

    const id = await ctx.db.insert("communityCharacters", {
      communityId: args.communityId,
      slug,
      name,
      role,
      ...(bio !== undefined ? { bio } : {}),
      instructions,
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      ...(location !== undefined ? { location } : {}),
      active,
      position: nextPosition,
      createdByUserId: args.userId,
      updatedByUserId: args.userId,
      createdAt: now,
      updatedAt: now,
    });
    const created = (await ctx.db.get(id))!;
    return {
      action: "created" as const,
      character: toBuilderCharacterView(created),
    };
  },
});
