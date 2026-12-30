import { useSyncExternalStore } from "react";
import { isValidCommunitySlug } from "./communitySlug";
import {
  MOBILE_SHELL_PATH_PREFIX,
  buildAppRoutePath,
  parseAppRouteFromPathname,
  readRouteId,
  stripShellVariantFromPathname,
  withoutCommunityRouteDetails,
  type AppRoutePathState,
  type CommunityKnowledgeView,
} from "./webAppRouteState";

// Where you are inside a page is part of its address (shared/webAppRouteState):
// /c/<slug>/chat/<channel>/<thread>, /c/<slug>/resources/<course>/<lesson>,
// /c/<slug>/resources/guide|brain, /c/<slug>/home/talk. The page reads it from the address and
// writes it back when you move; opening one adds a history entry, so the back
// button steps back through them.
//
// Before Nov 17 these rode on the query (?thread=, ?lesson=, ?view=). Those
// links still open the same place, and are rewritten to the path.

export type RouteDetailKey = "thread" | "lesson" | "view" | "membersView" | "member" | "conversation" | "event" | "homeView";
const LEGACY_TAGS: RouteDetailKey[] = ["thread", "lesson", "view"];
const CHANGE_EVENT = "polynet:route-detail";

type Split = { prefix: string; pathname: string; search: string; hash: string };

function split(path: string): Split {
  const parsed = new URL(String(path || "/"), "http://local.arx");
  const isPhone = parsed.pathname === MOBILE_SHELL_PATH_PREFIX || parsed.pathname.startsWith(`${MOBILE_SHELL_PATH_PREFIX}/`);
  const stripped = new URL(stripShellVariantFromPathname(parsed.pathname || "/"), "http://local.arx");
  return { prefix: isPhone ? MOBILE_SHELL_PATH_PREFIX : "", pathname: stripped.pathname || "/", search: parsed.search, hash: parsed.hash };
}

function join(parts: { prefix: string; pathname: string; search: string; hash: string }): string {
  const pathname = parts.prefix ? (parts.pathname === "/" ? parts.prefix : `${parts.prefix}${parts.pathname}`) : parts.pathname;
  return `${pathname}${parts.search}${parts.hash}`;
}

// Only replace the address segment. In particular, keep a lesson, a thread,
// the phone prefix and any query parameters on the original history entry.
export function withCommunityAddress(path: string, previous: string, current: string): string {
  if (!previous || previous === current || !isValidCommunitySlug(current)) return path;
  const parts = split(path);
  const route = parseAppRouteFromPathname(parts.pathname);
  if (route?.page !== "community" || route.communitySlug !== previous) return path;
  return join({ ...parts, pathname: parts.pathname.replace(/^\/c\/[^/]+/, "/c/" + current) });
}

function withoutLegacyTags(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of LEGACY_TAGS) params.delete(key);
  const text = params.toString();
  return text ? `?${text}` : "";
}

// The route at an address, with an old ?thread= / ?lesson= / ?view= tag read
// as the detail it stood for.
export function readRouteAt(path: string): AppRoutePathState | null {
  const parts = split(path);
  const route = parseAppRouteFromPathname(parts.pathname);
  if (!route || route.page !== "community") return route;
  const tags = new URLSearchParams(parts.search);
  const legacyView = tags.get("view");
  return {
    ...route,
    communityThreadId: route.communityThreadId ?? (route.communityTab === "chat" ? readRouteId(tags.get("thread")) : null),
    communityLessonId: route.communityLessonId ?? (route.communityResourceModuleId ? readRouteId(tags.get("lesson")) : null),
    communityKnowledgeView: route.communityKnowledgeView
      ?? (route.communityTab === "resources" && !route.communityResourceModuleId && (legacyView === "guide" || legacyView === "brain") ? legacyView : null),
  };
}

function detailOf(route: AppRoutePathState | null, key: RouteDetailKey): string | null {
  if (!route) return null;
  if (key === "thread") return route.communityThreadId ?? null;
  if (key === "lesson") return route.communityLessonId ?? null;
  if (key === "membersView") return route.communityMembersView ?? null;
  if (key === "member") return route.communityMemberKey ?? null;
  if (key === "conversation") return route.communityConversationId ?? null;
  if (key === "event") return route.communityEventKey ?? null;
  if (key === "homeView") return route.communityHomeView ?? null;
  return route.communityKnowledgeView ?? null;
}

export function readRouteDetailAt(path: string, key: RouteDetailKey): string | null {
  return detailOf(readRouteAt(path), key);
}

// The same address with one detail set or cleared. Null when the page there
// has no such detail (a thread is not part of Events).
export function pathWithRouteDetail(path: string, key: RouteDetailKey, value: string | null): string | null {
  const parts = split(path);
  const route = readRouteAt(path);
  if (!route || route.page !== "community") return null;
  const next: AppRoutePathState = { ...route };
  if (key === "thread") next.communityThreadId = readRouteId(value);
  else if (key === "lesson") next.communityLessonId = readRouteId(value);
  else if (key === "membersView") next.communityMembersView = value === "board" ? "board" : null;
  else if (key === "member") next.communityMemberKey = readRouteId(value);
  else if (key === "conversation") next.communityConversationId = readRouteId(value);
  else if (key === "event") next.communityEventKey = readRouteId(value);
  else if (key === "homeView") next.communityHomeView = value === "talk" ? "talk" : null;
  else next.communityKnowledgeView = value === "guide" || value === "brain" || value === "calls" ? (value as CommunityKnowledgeView) : null;
  const built = buildAppRoutePath(next);
  if (!built) return null;
  return join({ prefix: parts.prefix, pathname: built, search: withoutLegacyTags(parts.search), hash: parts.hash });
}

// The app writes the page's address from its own state, which holds no
// details. On the same page they are kept; on another page they are dropped.
// Old tags become the path here, once.
export function carryRouteDetails(nextPath: string, currentPath: string): string {
  const next = split(nextPath);
  const nextRoute = parseAppRouteFromPathname(next.pathname);
  const current = readRouteAt(currentPath);
  if (!nextRoute || !current || nextRoute.page !== "community" || current.page !== "community") return nextPath;
  const nextBase = buildAppRoutePath(withoutCommunityRouteDetails(nextRoute));
  const currentBase = buildAppRoutePath(withoutCommunityRouteDetails(current));
  if (!nextBase || nextBase !== currentBase) return nextPath;
  const built = buildAppRoutePath({
    ...nextRoute,
    communityThreadId: current.communityThreadId ?? null,
    communityLessonId: current.communityLessonId ?? null,
    communityKnowledgeView: current.communityKnowledgeView ?? null,
    communityMembersView: current.communityMembersView ?? null,
    communityMemberKey: current.communityMemberKey ?? null,
    communityConversationId: current.communityConversationId ?? null,
    communityEventKey: current.communityEventKey ?? null,
    communityHomeView: current.communityHomeView ?? null,
  });
  return built ? join({ ...next, pathname: built, search: withoutLegacyTags(next.search) }) : nextPath;
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function readRouteDetail(key: RouteDetailKey): string | null {
  if (typeof window === "undefined") return null;
  return readRouteDetailAt(currentPath(), key);
}

const DETAIL_HISTORY_STATE_KEY = "__polynetRouteDetail";

type RouteDetailHistoryMarker = {
  key: RouteDetailKey;
  parentPath: string;
};

function readDetailMarker(state: unknown): RouteDetailHistoryMarker | null {
  if (!state || typeof state !== "object") return null;
  const raw = (state as Record<string, unknown>)[DETAIL_HISTORY_STATE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const key = (raw as Record<string, unknown>).key;
  const parentPath = (raw as Record<string, unknown>).parentPath;
  if (typeof key !== "string" || typeof parentPath !== "string") return null;
  return { key: key as RouteDetailKey, parentPath };
}

function withDetailMarker(state: unknown, marker: RouteDetailHistoryMarker | null): Record<string, unknown> {
  const base = state && typeof state === "object" && !Array.isArray(state)
    ? { ...(state as Record<string, unknown>) }
    : {};
  if (marker) base[DETAIL_HISTORY_STATE_KEY] = marker;
  else delete base[DETAIL_HISTORY_STATE_KEY];
  return base;
}

// Details driven purely by `useRouteDetail` can safely pop their own pushed
// history entry on close via `history.back()`. Details mirrored into local
// controller refs (`thread`, `conversation`) close synchronously via
// `replaceState` so closing never races with async `popstate` or re-opens on Back.
const SYNC_CLOSE_ONLY_KEYS = new Set<RouteDetailKey>(["thread", "conversation"]);

// Opening a thread, a lesson or a view is a step you can go back from.
// Closing one (`value === null`) either pops the exact entry we pushed from its
// parent or replaces in place — never pushing a duplicate parent URL onto
// history that would re-open the closed detail on browser Back.
// `replace`: filling in a detail the page chose for you (the next lesson) is
// not a step to go back through.
export function writeRouteDetail(key: RouteDetailKey, value: string | null, options: { replace?: boolean } = {}): void {
  if (typeof window === "undefined") return;
  const now = currentPath();
  const next = pathWithRouteDetail(now, key, value);
  if (!next || next === now) return;
  // The first time an old tag is rewritten, nothing is opened or closed.
  const sameDetail = readRouteDetailAt(now, key) === readRouteDetailAt(next, key);
  if (value === null) {
    const marker = readDetailMarker(window.history.state);
    if (
      !options.replace &&
      !SYNC_CLOSE_ONLY_KEYS.has(key) &&
      marker &&
      marker.key === key &&
      marker.parentPath === next &&
      typeof window.history.back === "function"
    ) {
      window.history.back();
      return;
    }
    window.history.replaceState(withDetailMarker(window.history.state, null), "", next);
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return;
  }
  if (sameDetail || options.replace) {
    window.history.replaceState(window.history.state, "", next);
  } else {
    const parentOfNow = pathWithRouteDetail(now, key, null);
    const openedFromParent = Boolean(parentOfNow && parentOfNow === now);
    const nextState = withDetailMarker(
      window.history.state,
      openedFromParent ? { key, parentPath: now } : null,
    );
    window.history.pushState(nextState, "", next);
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

// The detail in the address now; changes with the back button too.
export function useRouteDetail(key: RouteDetailKey): string | null {
  return useSyncExternalStore(subscribe, () => readRouteDetail(key), () => null);
}

// One of the community's pages (events, pods), for the community in the
// address bar. The app follows the address on popstate.
export function goToCommunityPage(page: "events" | "pods"): void {
  if (typeof window === "undefined") return;
  const match = window.location.pathname.match(/^(\/m)?\/c\/([^/]+)/);
  if (!match) return;
  window.history.pushState({}, "", `${match[1] ?? ""}/c/${match[2]}/${page}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// A community's Guide settings (its plan), by its address: where a new
// community opens when its host picked a plan on the public pricing section.
export function goToCommunityGuideSettings(communitySlug: string): void {
  if (typeof window === "undefined") return;
  const slug = String(communitySlug ?? "").trim();
  if (!slug) return;
  const prefix = window.location.pathname.startsWith("/m/") ? "/m" : "";
  window.history.pushState({}, "", `${prefix}/c/${encodeURIComponent(slug)}/settings/agent`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// One lesson of a course in Knowledge, for the community in the address bar
// (the brain map's "Open the lesson"). The app follows the address on popstate.
// Knowledge → Calls for the community in the address bar (the after-call
// screen's "open it" rows). The app follows the address on popstate.
export function goToKnowledgeCalls(): void {
  if (typeof window === "undefined") return;
  const match = window.location.pathname.match(/^(\/m)?\/c\/([^/]+)/);
  if (!match) return;
  window.history.pushState({}, "", `${match[1] ?? ""}/c/${match[2]}/knowledge/calls`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function goToCourseLesson(courseId: string, lessonId: string): void {
  if (typeof window === "undefined") return;
  const match = window.location.pathname.match(/^(\/m)?\/c\/([^/]+)/);
  if (!match) return;
  window.history.pushState({}, "", `${match[1] ?? ""}/c/${match[2]}/knowledge/${encodeURIComponent(courseId)}/${encodeURIComponent(lessonId)}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// Members, or one member's record there (memberKey: "owner" or their
// membership), for the community in the address bar. Another page, so the
// address changes and the app follows it on popstate, as it does for Pods.
// `communitySlug`: another community's Members (a profile opened from a
// conversation that started there); by default, the one in the address bar.
export function goToMembersPage(memberKey: string | null = null, communitySlug: string | null = null): void {
  if (typeof window === "undefined") return;
  const match = window.location.pathname.match(/^(\/m)?\/c\/([^/]+)/);
  const prefix = match?.[1] ?? (window.location.pathname.startsWith("/m/") ? "/m" : "");
  const slug = communitySlug ? encodeURIComponent(communitySlug) : match?.[2];
  if (!slug) return;
  const key = readRouteId(memberKey);
  window.history.pushState({}, "", `${prefix}/c/${slug}/members${key ? `/${encodeURIComponent(key)}` : ""}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// A guide's check-in waiting for the host, opened from a member's profile
// (Neil, Nov 26: the AI's line is purple and takes you to where you act on
// it). Home, with that member's check-in opened once; a refresh just shows
// Home as usual.
let pendingHomeDraftHandle: string | null = null;
export function goToHomeDraft(memberHandle: string | null, communitySlug: string | null = null): void {
  if (typeof window === "undefined") return;
  const match = window.location.pathname.match(/^(\/m)?\/c\/([^/]+)/);
  const prefix = match?.[1] ?? (window.location.pathname.startsWith("/m/") ? "/m" : "");
  const slug = communitySlug ? encodeURIComponent(communitySlug) : match?.[2];
  if (!slug) return;
  pendingHomeDraftHandle = String(memberHandle ?? "").trim().replace(/^@+/, "").toLowerCase() || null;
  window.history.pushState({}, "", `${prefix}/c/${slug}/home`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// Home asks once which member's check-in to open; the answer is used up.
export function takeHomeDraftHandle(): string | null {
  const handle = pendingHomeDraftHandle;
  pendingHomeDraftHandle = null;
  return handle;
}
