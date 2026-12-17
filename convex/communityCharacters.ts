// Community-owned agentic characters (Slice 2.1).
//
// Characters are named personas of a community's single agent identity:
// - One community authority, one funding/quota allowance, one member tool ceiling.
// - Builders (owners/admins) define characters via MCP (`polynet_save_character`)
//   and inspect them at `/communities/<slug>/builder/characters.json`.
// - Members see only active characters' public fields (`slug`, `name`, `role`,
//   `bio`, `avatar_url`, `location`) via `GET /apps/v1/member/characters` — never
//   private builder `instructions`.
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requireCommunityManager } from "./communityCore";
import { safeMemberUrl } from "./connectedAppMemberLearning";

export const MAX_COMMUNITY_CHARACTERS = 12;
export const CHARACTER_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const CHARACTER_LOCATION_RE = /^[a-z][a-z0-9_-]{0,47}$/;
export const MAX_CHARACTER_NAME_CHARS = 60;
export const MAX_CHARACTER_ROLE_CHARS = 100;
export const MAX_CHARACTER_BIO_CHARS = 280;
export const MAX_CHARACTER_INSTRUCTIONS_CHARS = 4_000;
export const MAX_CHARACTER_URL_CHARS = 500;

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

export function normalizeCharacterSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toLowerCase();
  return CHARACTER_SLUG_RE.test(slug) ? slug : null;
}

function slugifyCharacterName(name: string): string | null {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return CHARACTER_SLUG_RE.test(base) ? base : null;
}

function normalizeRequiredText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.replace(/\r\n?/g, "\n").trim();
  if (!value || value.length > maxChars || value.includes("\0")) return null;
  return value;
}

function normalizeOptionalBio(raw: unknown): string | undefined | "invalid" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return "invalid";
  const value = raw.replace(/\r\n?/g, "\n").trim();
  if (!value) return undefined;
  if (value.length > MAX_CHARACTER_BIO_CHARS || value.includes("\0")) return "invalid";
  return value;
}

function normalizeOptionalLocation(raw: unknown): string | undefined | "invalid" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return "invalid";
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  return CHARACTER_LOCATION_RE.test(value) ? value : "invalid";
}

function normalizeOptionalAvatarUrl(raw: unknown): string | undefined | "invalid" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return "invalid";
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > MAX_CHARACTER_URL_CHARS) return "invalid";
  const safe = safeMemberUrl(value);
  return safe ? safe : "invalid";
}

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

export async function listActiveCharactersForMember(
  ctx: QueryCtx,
  communityId: Id<"communities">,
): Promise<MemberCharacterView[]> {
  const rows = await ctx.db
    .query("communityCharacters")
    .withIndex("by_community", (q) => q.eq("communityId", communityId))
    .take(MAX_COMMUNITY_CHARACTERS * 4);
  return rows
    .filter((row) => row.active)
    .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)
    .slice(0, MAX_COMMUNITY_CHARACTERS)
    .map(toMemberCharacterView);
}

export async function resolveActiveCharacterForMember(
  ctx: QueryCtx,
  communityId: Id<"communities">,
  slug: string,
): Promise<Doc<"communityCharacters"> | null> {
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
    const rows = await ctx.db
      .query("communityCharacters")
      .withIndex("by_community", (q) => q.eq("communityId", args.communityId))
      .take(MAX_COMMUNITY_CHARACTERS * 4);
    const sorted = [...rows].sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
    return {
      community_slug: community.slug,
      max_active_characters: MAX_COMMUNITY_CHARACTERS,
      active_count: sorted.filter((row) => row.active).length,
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
    if (args.operation !== "community.character.save") {
      throw new ConvexError("operation_not_found");
    }
    const raw = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
      ? args.input
      : {}) as Record<string, unknown>;

    const name = normalizeRequiredText(raw.name, MAX_CHARACTER_NAME_CHARS);
    const role = normalizeRequiredText(raw.character_role ?? raw.role, MAX_CHARACTER_ROLE_CHARS);
    const instructions = normalizeRequiredText(raw.instructions, MAX_CHARACTER_INSTRUCTIONS_CHARS);
    if (!name || !role || !instructions) {
      throw new ConvexError("invalid_character_input");
    }

    const slug = raw.slug !== undefined ? normalizeCharacterSlug(raw.slug) : slugifyCharacterName(name);
    if (!slug) {
      throw new ConvexError("invalid_character_slug");
    }

    const bio = normalizeOptionalBio(raw.bio);
    const location = normalizeOptionalLocation(raw.location);
    const avatarUrl = normalizeOptionalAvatarUrl(raw.avatar_url);
    if (bio === "invalid" || location === "invalid" || avatarUrl === "invalid") {
      throw new ConvexError("invalid_character_input");
    }

    const existing = await ctx.db
      .query("communityCharacters")
      .withIndex("by_community_slug", (q) => q.eq("communityId", args.communityId).eq("slug", slug))
      .unique();

    const active = raw.active === undefined ? (existing ? existing.active : true) : Boolean(raw.active);
    const hasExplicitPosition =
      typeof raw.position === "number" && Number.isInteger(raw.position) && raw.position >= 0 && raw.position <= 99;
    if (raw.position !== undefined && !hasExplicitPosition) {
      throw new ConvexError("invalid_character_input");
    }

    const allRows = await ctx.db
      .query("communityCharacters")
      .withIndex("by_community", (q) => q.eq("communityId", args.communityId))
      .take(MAX_COMMUNITY_CHARACTERS * 4);

    if (active && (!existing || !existing.active)) {
      const activeCount = allRows.filter((row) => row.active).length;
      if (activeCount >= MAX_COMMUNITY_CHARACTERS) {
        throw new ConvexError("character_limit_reached");
      }
    }

    const now = Date.now();
    const nextPosition = hasExplicitPosition
      ? (raw.position as number)
      : existing
        ? existing.position
        : allRows.reduce((max, row) => Math.max(max, row.position), -1) + 1;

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
