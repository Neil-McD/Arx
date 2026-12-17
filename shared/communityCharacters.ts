// Character input is validated both at the MCP boundary and inside the mutation.
export const MAX_COMMUNITY_CHARACTERS = 12;
export const MAX_COMMUNITY_CHARACTER_ROWS = 48;
export const MAX_CHARACTER_SLUG_CHARS = 32;
export const MAX_CHARACTER_LOCATION_CHARS = 48;
export const MAX_CHARACTER_NAME_CHARS = 60;
export const MAX_CHARACTER_ROLE_CHARS = 100;
export const MAX_CHARACTER_BIO_CHARS = 280;
export const MAX_CHARACTER_INSTRUCTIONS_CHARS = 4_000;
export const MAX_CHARACTER_URL_CHARS = 500;
export const MAX_CHARACTER_POSITION = 99;
export const CHARACTER_SLUG_RE = new RegExp(`^[a-z0-9][a-z0-9-]{0,${MAX_CHARACTER_SLUG_CHARS - 1}}$`);
export const CHARACTER_LOCATION_RE = new RegExp(`^[a-z][a-z0-9_-]{0,${MAX_CHARACTER_LOCATION_CHARS - 1}}$`);

export function normalizeCharacterSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toLowerCase();
  return CHARACTER_SLUG_RE.test(slug) ? slug : null;
}

function displayLine(raw: unknown, max: number) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length <= max && !/[\0\r\n\u0085\u2028\u2029]/.test(raw) ? trimmed : null;
}

export function parseCharacterSave(raw: Record<string, unknown>) {
  const invalid = { error: "invalid_character_input" } as const;
  const name = displayLine(raw.name, MAX_CHARACTER_NAME_CHARS);
  const role = displayLine(raw.character_role ?? raw.role, MAX_CHARACTER_ROLE_CHARS);
  const bio = displayLine(raw.bio ?? "", MAX_CHARACTER_BIO_CHARS);
  const avatarUrl = displayLine(raw.avatar_url ?? "", MAX_CHARACTER_URL_CHARS);
  const location = displayLine(raw.location ?? "", MAX_CHARACTER_LOCATION_CHARS)?.toLowerCase();
  const instructions = typeof raw.instructions === "string" ? raw.instructions.replace(/\r\n?/g, "\n").trim() : "";
  const { active, position } = raw;
  if (!name || !role || bio === null || avatarUrl === null || location === undefined ||
      (location && !CHARACTER_LOCATION_RE.test(location)) ||
      !instructions || instructions.length > MAX_CHARACTER_INSTRUCTIONS_CHARS || instructions.includes("\0") ||
      (active !== undefined && typeof active !== "boolean") ||
      (position !== undefined && (typeof position !== "number" || !Number.isInteger(position) ||
        position < 0 || position > MAX_CHARACTER_POSITION))) return invalid;

  const slug = normalizeCharacterSlug(raw.slug === undefined
    ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, MAX_CHARACTER_SLUG_CHARS).replace(/-+$/, "")
    : raw.slug);
  if (!slug) return { error: "invalid_character_slug" } as const;
  return { slug, name, role, instructions, bio: bio || undefined, avatarUrl: avatarUrl || undefined,
    location: location || undefined, active, position };
}
