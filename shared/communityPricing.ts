// Parse the founder's USD input as whole cents. Never strip arbitrary
// characters or round an ambiguous amount into a different offer.
export function usdPriceCents(raw: string): number | null {
  const match = /^\$?(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (!match) return null;
  const cents = Number(match[1] + (match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

// Stripe's USD minimum and the existing launch ceiling. Other settlement
// currencies may still be subject to a different provider minimum.
export function isMembershipPrice(cents: unknown): cents is number {
  return typeof cents === "number" && Number.isSafeInteger(cents) && cents >= 50 && cents <= 9_999_999;
}

export function isPlanOrPodPrice(cents: unknown): cents is number {
  return typeof cents === "number" && Number.isSafeInteger(cents) && cents >= 100 && cents <= 1_000_000;
}

export const MEMBERSHIP_PRICE_HELP = "Enter $0.50 to $99,999.99 with up to two decimal places.";
