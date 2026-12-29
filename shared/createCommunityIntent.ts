import { isValidCommunitySlug } from "./communitySlug";
import { toCanonicalCommunityVisibility } from "./communityVisibility";

export type CommunityLaunchOffer = { about: string; listed: boolean; monthlyCents: number | null; instantJoin?: boolean };

export type CreateCommunityIntentDraft = {
  launch?: CommunityLaunchOffer;
  name: string;
  slug: string;
  slug_edited: boolean;
  visibility: "published" | "unlisted";
  one_liner: string | null;
};

export function normalizeCreateCommunityIntentDraft(input: unknown): CreateCommunityIntentDraft | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const slug = typeof record.slug === "string" ? record.slug.trim().toLowerCase() : "";
  const slug_edited = Boolean(record.slug_edited);
  const visibility = toCanonicalCommunityVisibility(record.visibility, "unlisted");
  const one_liner = typeof record.one_liner === "string" ? record.one_liner.trim() || null : null;

  let launch: CommunityLaunchOffer | undefined;
  if (record.launch !== undefined) {
    if (!record.launch || typeof record.launch !== "object") return null;
    const { about, listed, monthlyCents, instantJoin } = record.launch as Record<string, unknown>;
    if (typeof about !== "string" || about.length > 4000 || typeof listed !== "boolean") return null;
    if (monthlyCents !== null && (typeof monthlyCents !== "number" ||
        !Number.isSafeInteger(monthlyCents) || monthlyCents <= 0 || monthlyCents > 9_999_999)) return null;
    if (instantJoin !== undefined && typeof instantJoin !== "boolean") return null;
    if (instantJoin && monthlyCents !== null) return null;
    launch = { about, listed, monthlyCents, ...(instantJoin ? { instantJoin } : {}) };
  }
  if (!name) return null;
  if (!isValidCommunitySlug(slug)) return null;

  return {
    name,
    slug,
    ...(launch ? { launch } : {}),
    slug_edited,
    visibility,
    one_liner,
  };
}
