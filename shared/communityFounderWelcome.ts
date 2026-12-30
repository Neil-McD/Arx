const FOUNDER_WELCOME_VERSION = 1;

// General is shared by every member. Launch and payment setup live in the
// founder's launch dialog and settings. Keep the original key across upgrades.
export const COMMUNITY_WELCOME_TEXT =
  "Welcome! What brought you here? Say hello and share one thing you’d like to do with the group.";

export function communityFounderWelcomeIdempotencyKey(communityId: unknown): string {
  const normalizedCommunityId = String(communityId ?? "").trim();
  if (!normalizedCommunityId) throw new Error("community_founder_welcome_community_required");
  return `founder_welcome:v${FOUNDER_WELCOME_VERSION}:${normalizedCommunityId}`;
}
