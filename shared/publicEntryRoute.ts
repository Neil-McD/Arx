import { STANDALONE_APP_LAUNCH_SEARCH_PARAM, STANDALONE_APP_LAUNCH_SEARCH_VALUE } from "./webAppRouteState";

export type PublicEntryRoute =
  | { kind: "landing" }
  | { kind: "discover" }
  | { kind: "pricing" }
  | { kind: "docs"; slug: string | null }
  | { kind: "information"; page: "ownership" | "developers" | "lab" }
  | { kind: "community_landing"; slug: string };

const BYPASS_QUERY_KEYS = [
  "code",
  "state",
  "error",
  "checkout",
  "intent",
  "billing",
  "billing_checkout",
  "founder_checkout",
  "setup_intent",
  "stripe_connect",
  "connect",
] as const;

const CANONICAL_COMMUNITY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

export function communityCheckoutReturnId(value: string | null): string | null {
  return value && /^chk_[a-f0-9]{32}$/.test(value) ? value : null;
}

function splitNormalizedSegments(pathname: string): string[] {
  return String(pathname ?? "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/**
 * Classifies clean public visitor URLs that can paint directly inside the
 * lightweight PublicVisitorShell without downloading the full signed-in Studio
 * app bundle or Studio stylesheet first.
 *
 * Returns null for authenticated app routes, OAuth/Stripe/checkout return URLs,
 * standalone PWA launches, or pending auth flows so those mount App directly.
 */
export function resolvePublicEntryRoute(params: {
  pathname: string;
  search?: string;
  hasRecentAuthFlowPending?: boolean;
}): PublicEntryRoute | null {
  if (params.hasRecentAuthFlowPending) return null;

  const search = String(params.search ?? "").trim();
  if (search) {
    const query = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    if (query.get(STANDALONE_APP_LAUNCH_SEARCH_PARAM) === STANDALONE_APP_LAUNCH_SEARCH_VALUE) {
      return null;
    }
    for (const key of BYPASS_QUERY_KEYS) {
      if (query.has(key)) return null;
    }
  }

  const segments = splitNormalizedSegments(params.pathname);
  if (segments.length === 0) {
    return { kind: "landing" };
  }
  if (segments.length === 1 && segments[0].toLowerCase() === "discover") {
    return { kind: "discover" };
  }
  if (segments.length === 1 && segments[0].toLowerCase() === "pricing") {
    return { kind: "pricing" };
  }
  if (segments[0] === "docs" && segments.slice(1).every((part) => /^[a-z0-9-]+$/.test(part))) {
    return { kind: "docs", slug: segments.slice(1).join("/") || null };
  }
  if (segments.length === 1) {
    const page = segments[0].toLowerCase();
    if (page === "ownership" || page === "developers" || page === "lab") return { kind: "information", page };
  }
  if (segments.length === 2 && segments[0].toLowerCase() === "c") {
    let slug = "";
    try {
      slug = decodeURIComponent(segments[1]).trim();
    } catch {
      return null;
    }
    if (slug && slug !== "preview" && CANONICAL_COMMUNITY_SLUG_RE.test(slug)) {
      return { kind: "community_landing", slug };
    }
  }

  return null;
}
