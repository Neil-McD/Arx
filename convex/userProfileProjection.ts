import { getUniqueUserProfileDetailByUserId } from "./profileCore";
import { getCachedUserDocsByPublicId } from "./communityCore";
import { normalizeSocialProfileLinks, type SocialProfileLinks } from "../shared/socialProfileLinks";

export type EmbeddedUserProfile = {
  user_id: string;
  display_name: string | null;
  handle: string | null;
  normalized_handle: string | null;
  bio: string | null;
  social_links: SocialProfileLinks;
  avatar_url: string | null;
  avatar_storage_id: string | null;
  avatar_focus_x: number;
  avatar_focus_y: number;
  avatar_zoom: number;
};

type UserProfileProjectionUserRow = {
  _id: any;
  authSubject?: string;
  handle?: string;
  normalizedHandle?: string;
  displayName?: string;
  avatarUrl?: string;
};

type UserProfileProjectionDetailRow = {
  displayName?: string;
  bio?: string;
  socialLinks?: Record<string, unknown>;
  avatarUrl?: string;
  avatarStorageId?: any;
  avatarFocusX?: number;
  avatarFocusY?: number;
  avatarZoom?: number;
};

function normalizeOptionalText(value: unknown): string | null {
  const normalized = String(value ?? "").trim();
  return normalized || null;
}

function normalizeAvatarFocus(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0.5;
  return Math.max(0, Math.min(1, parsed));
}

function normalizeAvatarZoom(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.min(2.5, parsed));
}

async function maybeResolveStorageUrl(ctx: any, storageId: unknown): Promise<string | null> {
  if (!storageId) return null;
  try {
    const resolved = await ctx.storage.getUrl(storageId);
    return normalizeOptionalText(resolved);
  } catch {
    return null;
  }
}

export async function resolveUserProfileDisplayProjectionForUser(
  ctx: any,
  user: UserProfileProjectionUserRow,
  detail?: UserProfileProjectionDetailRow | null,
) {
  const profile =
    detail === undefined
      ? await getUniqueUserProfileDetailByUserId<UserProfileProjectionDetailRow>(
          ctx,
          user._id,
        )
      : detail;
  const storageAvatarUrl = await maybeResolveStorageUrl(ctx, profile?.avatarStorageId);
  const profileAvatarUrl = normalizeOptionalText(profile?.avatarUrl);
  const accountAvatarUrl = normalizeOptionalText(user.avatarUrl);

  return {
    display_name: normalizeOptionalText(profile?.displayName) ?? normalizeOptionalText(user.displayName),
    avatar_url: storageAvatarUrl ?? profileAvatarUrl ?? accountAvatarUrl,
    avatar_storage_id: profile?.avatarStorageId ? String(profile.avatarStorageId) : null,
    avatar_focus_x: normalizeAvatarFocus(profile?.avatarFocusX),
    avatar_focus_y: normalizeAvatarFocus(profile?.avatarFocusY),
    avatar_zoom: normalizeAvatarZoom(profile?.avatarZoom),
  };
}

export async function resolveUserProfileDisplayProjection(ctx: any, userId: any) {
  const user = (await ctx.db.get(userId)) as UserProfileProjectionUserRow | null;
  if (!user) {
    return {
      display_name: null,
      avatar_url: null,
      avatar_storage_id: null,
      avatar_focus_x: 0.5,
      avatar_focus_y: 0.5,
      avatar_zoom: 1,
    };
  }
  return await resolveUserProfileDisplayProjectionForUser(ctx, user);
}

const MAX_EMBEDDED_PROFILES_PER_QUERY = 500;

export async function resolveEmbeddedUserProfilesByPublicIds(
  ctx: any,
  publicUserIds: Iterable<string | null | undefined>,
  userIdCache?: Map<string, string | null>,
): Promise<Record<string, EmbeddedUserProfile>> {
  const userDocCache = getCachedUserDocsByPublicId(userIdCache);
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of publicUserIds) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= MAX_EMBEDDED_PROFILES_PER_QUERY) break;
  }
  if (uniqueIds.length === 0) return {};
  const entries = await Promise.all(
    uniqueIds.map(async (publicId): Promise<[string, EmbeddedUserProfile] | null> => {
      const cachedUser = userDocCache?.get(publicId) as UserProfileProjectionUserRow | null | undefined;
      const user =
        cachedUser !== undefined
          ? cachedUser
          : ((await ctx.db
              .query("users")
              .withIndex("by_authSubject", (q: any) => q.eq("authSubject", publicId))
              .first()) as UserProfileProjectionUserRow | null);
      if (!user) return null;
      const detail = await getUniqueUserProfileDetailByUserId<UserProfileProjectionDetailRow>(ctx, user._id);
      const display = await resolveUserProfileDisplayProjectionForUser(ctx, user, detail);
      const resolvedPublicId = String(user.authSubject ?? publicId).trim() || publicId;
      return [
        resolvedPublicId,
        {
          user_id: resolvedPublicId,
          handle: user.handle ?? null,
          normalized_handle: user.normalizedHandle ?? null,
          bio: detail?.bio ?? null,
          social_links: normalizeSocialProfileLinks((detail?.socialLinks ?? {}) as Record<string, unknown>),
          ...display,
        },
      ];
    }),
  );
  const profiles: Record<string, EmbeddedUserProfile> = {};
  for (const entry of entries) {
    if (entry) profiles[entry[0]] = entry[1];
  }
  return profiles;
}
