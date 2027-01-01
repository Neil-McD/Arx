import {
  parseCommunitySettingsPane,
  parseCommunityTab,
  type AppPage,
  type AppView,
  type CommunitySettingsPane,
  type CommunityTab,
  type SettingsPage,
} from "./appShellNavigation";
import { requestsDesktopMembers, requestsDesktopReadSync } from "./connectedAppMemberScopes";
import { MAC_INBOX_CLIENT_ID, parseMacInboxAuthorize } from "./macInbox";

export type CommunityKnowledgeView = "guide" | "brain" | "calls";
const KNOWLEDGE_VIEWS = new Set<string>(["guide", "brain", "calls"]);
// Home has its front and the conversation with the guide (/home/talk).
export type CommunityHomeView = "talk";
// Members has its Table (/members) and Board (/members/board).
export type CommunityMembersView = "board";
// Ids in an address are plain ids; anything else is not a place.
const ROUTE_ID = /^[A-Za-z0-9_-]{1,80}$/;
export function readRouteId(value: unknown): string | null {
  const id = String(value ?? "").trim();
  return ROUTE_ID.test(id) ? id : null;
}

export type PublicRoute =
  | { kind: "app" }
  | { kind: "community_funnel"; slug: string };

export type AppShellVariant = "standard" | "mobile";

export type AppRouteState = {
  page: AppPage;
  view: AppView;
  settingsPage: SettingsPage;
  settingsIndex?: boolean;
  communitySlug: string | null;
  communityTab: CommunityTab;
  communityChannelSlug?: string | null;
  communityResourceModuleId?: string | null;
  // Pods: /c/:slug/pods/:podSlug opens that pod's page (docs/specs/pods-v0.md).
  communityPodSlug?: string | null;
  communitySettingsPane?: CommunitySettingsPane | null;
  // Where you are inside a page, kept in the address so a refresh, the back
  // button and a shared link come back to it: the open thread in a channel or
  // a pod's room, the lesson in a course, a view of Knowledge.
  communityThreadId?: string | null;
  communityLessonId?: string | null;
  communityKnowledgeView?: CommunityKnowledgeView | null;
  // On Members: Board view (/members/board) and/or one member's record (their
  // membership id), or the join requests waiting ("requests").
  communityMembersView?: CommunityMembersView | null;
  communityMemberKey?: string | null;
  // In Inbox: the conversation open.
  communityConversationId?: string | null;
  // On Events: the event picked (eventAddressKey of its id).
  communityEventKey?: string | null;
  // On Home: the conversation with the guide open.
  communityHomeView?: CommunityHomeView | null;
  docsSlug?: string | null;
};

export type AppRoutePathState = {
  page: AppPage;
  view: AppView;
  settingsPage: SettingsPage;
  settingsIndex?: boolean;
  communitySlug: string | null;
  communityTab: CommunityTab;
  communityChannelSlug?: string | null;
  communityResourceModuleId?: string | null;
  // Pods: /c/:slug/pods/:podSlug opens that pod's page (docs/specs/pods-v0.md).
  communityPodSlug?: string | null;
  communitySettingsPane?: CommunitySettingsPane | null;
  // Where you are inside a page, kept in the address so a refresh, the back
  // button and a shared link come back to it: the open thread in a channel or
  // a pod's room, the lesson in a course, a view of Knowledge.
  communityThreadId?: string | null;
  communityLessonId?: string | null;
  communityKnowledgeView?: CommunityKnowledgeView | null;
  communityMembersView?: CommunityMembersView | null;
  communityMemberKey?: string | null;
  // In Inbox: the conversation open.
  communityConversationId?: string | null;
  communityEventKey?: string | null;
  communityHomeView?: CommunityHomeView | null;
  docsSlug?: string | null;
};

/**
 * The canonical semantic destination derived from a route.
 *
 * AppRoutePathState remains the compatibility adapter for the existing shell
 * state while consumers migrate. New shell decisions should use this union so
 * impossible combinations such as contradictory community destinations
 * are not re-interpreted independently in each component.
 */
export type WebDestination =
  | { kind: "platform_entry" }
  | { kind: "onboarding" }
  | { kind: "discover" }
  | { kind: "docs"; slug: string | null }
  | { kind: "global_settings"; page: SettingsPage; index: boolean }
  | { kind: "community_funnel"; slug: string }
  | { kind: "community_home"; slug: string }
  | { kind: "community_chat"; slug: string; channelSlug: string | null }
  | { kind: "community_resources"; slug: string; moduleId: string | null }
  | { kind: "community_events"; slug: string }
  | { kind: "community_pods"; slug: string; podSlug: string | null }
  | { kind: "community_members"; slug: string }
  | { kind: "community_inbox"; slug: string }
  | { kind: "community_discover"; slug: string }
  | { kind: "community_agent"; slug: string }
  | { kind: "community_settings"; slug: string; pane: CommunitySettingsPane }
  | { kind: "community_analytics"; slug: string };

export const DEFAULT_POST_SIGN_IN_PATH = "/";
export const MOBILE_SHELL_PATH_PREFIX = "/m";
export const STANDALONE_APP_LAUNCH_SEARCH_PARAM = "launch";
export const STANDALONE_APP_LAUNCH_SEARCH_VALUE = "app";

export type LegacyWorkspaceRouteContext = {
  kind: "root" | "thread" | "community";
  communitySlug: string | null;
};

const RESERVED_WORKSPACE_ROUTE_SEGMENTS = new Set([
  "apps",
  "community",
  "files",
  "project",
  "projects",
  "settings",
  "skills",
  "setup",
  "thread",
]);

export function isReservedWorkspaceRouteSegment(value: string | null | undefined): boolean {
  const segment = String(value ?? "").trim().toLowerCase();
  return Boolean(segment && RESERVED_WORKSPACE_ROUTE_SEGMENTS.has(segment));
}

function joinPathWithQueryAndHash(pathname: string, search: string, hash: string): string {
  return `${pathname || "/"}${search || ""}${hash || ""}` || "/";
}

function isPublicRoutePath(pathname: string): boolean {
  const segments = splitPathSegments(pathname);
  if (segments[0] !== "c") return false;
  return segments.length === 2 || (segments.length === 3 && segments[2] === "preview");
}

export function readShellVariantFromPathname(pathname: string): AppShellVariant {
  const segments = splitPathSegments(pathname);
  return segments[0] === "m" ? "mobile" : "standard";
}

export function resolveInitialAppShellVariant(params: {
  pathname: string | null | undefined;
  search?: string | null;
  standalone?: boolean;
  // A phone always gets the phone layout, whatever link it opened.
  phone?: boolean;
}): AppShellVariant {
  if (params.phone === true) return "mobile";
  const isStandaloneLaunch =
    params.standalone === true
    && new URLSearchParams(String(params.search ?? "")).get(
      STANDALONE_APP_LAUNCH_SEARCH_PARAM,
    ) === STANDALONE_APP_LAUNCH_SEARCH_VALUE;
  return isStandaloneLaunch
    ? "mobile"
    : readShellVariantFromPathname(String(params.pathname || "/"));
}

export function stripShellVariantFromPathname(pathname: string): string {
  const parsed = new URL(String(pathname || "/"), "http://local.arx");
  const segments = splitPathSegments(parsed.pathname);
  if (segments[0] !== "m") {
    return joinPathWithQueryAndHash(parsed.pathname || "/", parsed.search, parsed.hash);
  }
  const normalizedPathname = segments.length <= 1 ? "/" : `/${segments.slice(1).map(encodeURIComponent).join("/")}`;
  return joinPathWithQueryAndHash(normalizedPathname, parsed.search, parsed.hash);
}

export function isRootAppRoutePath(pathname: string): boolean {
  const parsed = new URL(String(pathname || "/"), "http://local.arx");
  const stripped = stripShellVariantFromPathname(parsed.pathname || "/");
  const strippedParsed = new URL(stripped, "http://local.arx");
  return (strippedParsed.pathname || "/") === "/";
}

export function applyShellVariantToAppPath(path: string, shellVariant: AppShellVariant): string {
  const raw = String(path ?? "").trim();
  if (!raw.startsWith("/")) return raw;
  const parsed = new URL(raw, "http://local.arx");
  const stripped = stripShellVariantFromPathname(joinPathWithQueryAndHash(parsed.pathname, parsed.search, parsed.hash));
  const strippedParsed = new URL(stripped, "http://local.arx");
  const appPathState = parseAppRouteFromPathname(strippedParsed.pathname || "/");
  if (!appPathState) {
    return raw;
  }
  const normalizedBasePath = strippedParsed.pathname || "/";
  const nextPathname =
    shellVariant === "mobile"
      ? normalizedBasePath === "/"
        ? MOBILE_SHELL_PATH_PREFIX
        : `${MOBILE_SHELL_PATH_PREFIX}${normalizedBasePath}`
      : normalizedBasePath;
  return joinPathWithQueryAndHash(nextPathname, strippedParsed.search, strippedParsed.hash);
}

export function applyShellVariantToPublicPath(path: string, shellVariant: AppShellVariant): string {
  const raw = String(path ?? "").trim();
  if (!raw.startsWith("/")) return raw;
  const parsed = new URL(raw, "http://local.arx");
  const stripped = stripShellVariantFromPathname(joinPathWithQueryAndHash(parsed.pathname, parsed.search, parsed.hash));
  const strippedParsed = new URL(stripped, "http://local.arx");
  const normalizedBasePath = strippedParsed.pathname || "/";
  if (!isPublicRoutePath(normalizedBasePath)) {
    return raw;
  }
  const nextPathname =
    shellVariant === "mobile"
      ? normalizedBasePath === "/"
        ? MOBILE_SHELL_PATH_PREFIX
        : `${MOBILE_SHELL_PATH_PREFIX}${normalizedBasePath}`
      : normalizedBasePath;
  return joinPathWithQueryAndHash(nextPathname, strippedParsed.search, strippedParsed.hash);
}

export function applyShellVariantToKnownPath(path: string, shellVariant: AppShellVariant): string {
  const raw = String(path ?? "").trim();
  if (!raw.startsWith("/")) return raw;
  const appPath = applyShellVariantToAppPath(raw, shellVariant);
  if (appPath !== raw) return appPath;
  return applyShellVariantToPublicPath(raw, shellVariant);
}

export function buildSettingsPath(settingsPage: SettingsPage): string {
  return `/settings/${encodeURIComponent(settingsPage)}`;
}

export function buildSettingsIndexPath(): string {
  return "/settings";
}

export function buildCommunityTabPath(
  communitySlug: string | null | undefined,
  communityTab: CommunityTab,
  communityResourceModuleId?: string | null,
  communitySettingsPane?: CommunitySettingsPane | null,
  communityChannelSlug?: string | null,
  communityPodSlug?: string | null,
): string | null {
  const slug = String(communitySlug ?? "").trim();
  if (!slug) return null;
  const podSlug = String(communityPodSlug ?? "").trim().toLowerCase();
  if (communityTab === "pods" && podSlug) {
    return `/c/${encodeURIComponent(slug)}/pods/${encodeURIComponent(podSlug)}`;
  }
  // The words in the address; inside the app the tabs keep their names.
  const tabSegment = communityTab === "agent" ? "home" : communityTab === "resources" ? "knowledge" : communityTab;
  const moduleId = String(communityResourceModuleId ?? "").trim();
  const channelSlug = String(communityChannelSlug ?? "").trim().toLowerCase();
  if (communityTab === "chat" && channelSlug && channelSlug !== "general") {
    return `/c/${encodeURIComponent(slug)}/${tabSegment}/${encodeURIComponent(channelSlug)}`;
  }
  if (communityTab === "resources" && moduleId) {
    return `/c/${encodeURIComponent(slug)}/${tabSegment}/${encodeURIComponent(moduleId)}`;
  }
  const settingsPane = parseCommunitySettingsPane(communitySettingsPane);
  if (communityTab === "settings") {
    return `/c/${encodeURIComponent(slug)}/${tabSegment}/${encodeURIComponent(settingsPane)}`;
  }
  return `/c/${encodeURIComponent(slug)}/${tabSegment}`;
}

export function buildCommunityHomePath(
  communitySlug: string | null | undefined,
): string | null {
  const slug = String(communitySlug ?? "").trim();
  if (!slug) return null;
  return `/c/${encodeURIComponent(slug)}/browse`;
}


// Someone who starts on a community's site (or Sign in with Polynet) and has to
// set up their Polynet account first comes to /onboarding and, once set up, goes
// back to that community's join page (preserving selected plan/period/app) or to
// the exact validated /oauth/authorize request. Only strictly validated internal
// slugs/params or /oauth/authorize paths travel, so links can never open-redirect.
const SETUP_RETURN_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SETUP_RETURN_PLAN = /^[a-z0-9_-]{1,64}$/;
const SETUP_RETURN_APP_ID = /^app_[a-f0-9]{20}$/;
export const SETUP_RETURN_STORAGE_KEY = "polynet:setup-return-community";
export const SETUP_RETURN_TARGET_STORAGE_KEY = "polynet:setup-return-target";
export const OAUTH_JOIN_RETURN_STORAGE_KEY = "polynet:oauth-join-return";

export type SetupReturnTarget =
  | {
      kind: "community";
      community: string;
      memberOnly?: boolean;
      plan?: string | null;
      period?: "monthly" | "annual" | null;
      app?: string | null;
    }
  | {
      kind: "oauth";
      path: string;
    };

export function sanitizeOAuthAuthorizeReturnPath(
  raw: string | null | undefined,
  expectedAppId?: string | null,
): string | null {
  const value = String(raw ?? "").trim();
  if (!value || !value.startsWith("/oauth/authorize?") || value.startsWith("//") || value.includes("\\")) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value, "https://polynet.local");
    if (parsed.origin !== "https://polynet.local" || parsed.pathname !== "/oauth/authorize") {
      return null;
    }
    const responseType = parsed.searchParams.get("response_type");
    const clientId = String(parsed.searchParams.get("client_id") ?? "").trim();
    const redirectUri = String(parsed.searchParams.get("redirect_uri") ?? "").trim();
    const knownClient = clientId === MAC_INBOX_CLIENT_ID
      ? parseMacInboxAuthorize(parsed.search) !== null
      : SETUP_RETURN_APP_ID.test(clientId);
    if (responseType !== "code" || !knownClient || !redirectUri) {
      return null;
    }
    if (expectedAppId && clientId !== expectedAppId) return null;
    if (parsed.searchParams.has("desktop_read_sync") && !requestsDesktopReadSync(parsed.searchParams)) return null;
    if (parsed.searchParams.has("desktop_members") && !requestsDesktopMembers(parsed.searchParams)) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function readSetupReturnCommunity(search: string | null | undefined): string | null {
  let value = "";
  try { value = new URLSearchParams(String(search ?? "")).get("community") ?? ""; } catch { return null; }
  const slug = value.trim().toLowerCase();
  return SETUP_RETURN_SLUG.test(slug) ? slug : null;
}

export function readSetupReturnTargetFromSearch(search: string | null | undefined): SetupReturnTarget | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(String(search ?? ""));
  } catch {
    return null;
  }
  const slug = (params.get("community") ?? "").trim().toLowerCase();
  if (!SETUP_RETURN_SLUG.test(slug)) return null;
  const rawPlan = (params.get("plan") ?? "").trim().toLowerCase();
  const plan = SETUP_RETURN_PLAN.test(rawPlan) ? rawPlan : null;
  const rawPeriod = (params.get("period") ?? "").trim().toLowerCase();
  const period = rawPeriod === "monthly" || rawPeriod === "annual" ? rawPeriod : null;
  const rawApp = (params.get("app") ?? "").trim();
  const app = SETUP_RETURN_APP_ID.test(rawApp) ? rawApp : null;
  if (params.getAll("intent").includes("member")) return { kind: "community", community: slug, app, memberOnly: true };
  return { kind: "community", community: slug, plan, period, app };
}

export function buildOnboardingUrlForCommunityReturn(args: {
  community: string;
  memberOnly?: boolean;
  plan?: string | null;
  period?: string | null;
  app?: string | null;
}): string {
  const params = new URLSearchParams();
  params.set("community", args.community.trim().toLowerCase());
  if (args.memberOnly) params.set("intent", "member");
  const plan = String(args.plan ?? "").trim().toLowerCase();
  if (SETUP_RETURN_PLAN.test(plan)) params.set("plan", plan);
  const period = String(args.period ?? "").trim().toLowerCase();
  if (period === "monthly" || period === "annual") params.set("period", period);
  const app = String(args.app ?? "").trim();
  if (SETUP_RETURN_APP_ID.test(app)) params.set("app", app);
  return `/onboarding?${params.toString()}`;
}

export function buildSetupReturnUrl(target: SetupReturnTarget): string | null {
  if (target.kind === "oauth") {
    return sanitizeOAuthAuthorizeReturnPath(target.path);
  }
  const slug = target.community.trim().toLowerCase();
  if (!SETUP_RETURN_SLUG.test(slug)) return null;
  const funnelPath = buildCommunityFunnelPath(slug);
  if (!funnelPath) return null;
  if (target.memberOnly) {
    if (!target.app || !SETUP_RETURN_APP_ID.test(target.app)) return null;
    return `${funnelPath}?intent=member&app=${target.app}`;
  }
  const params = new URLSearchParams();
  params.set("intent", "join");
  if (target.plan && SETUP_RETURN_PLAN.test(target.plan)) params.set("plan", target.plan);
  if (target.period === "monthly" || target.period === "annual") params.set("period", target.period);
  if (target.app && SETUP_RETURN_APP_ID.test(target.app)) params.set("app", target.app);
  return `${funnelPath}?${params.toString()}`;
}

export function buildCommunityFunnelPath(communitySlug: string | null | undefined): string | null {
  const slug = String(communitySlug ?? "").trim();
  if (!slug) return null;
  return `/c/${encodeURIComponent(slug)}`;
}

function splitPathSegments(pathname: string): string[] {
  return String(pathname ?? "")
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment).trim();
      } catch {
        return segment.trim();
      }
    })
    .filter(Boolean);
}

export function readLegacyWorkspaceRouteContext(
  pathname: string | null | undefined,
): LegacyWorkspaceRouteContext | null {
  const parsed = new URL(String(pathname || "/"), "http://local.arx");
  const stripped = stripShellVariantFromPathname(parsed.pathname || "/");
  const segments = splitPathSegments(new URL(stripped, "http://local.arx").pathname);
  if (segments[0] !== "workspace") return null;
  if (segments[1] === "thread") {
    return { kind: "thread", communitySlug: null };
  }
  const communitySlug =
    segments[1] === "community"
      ? String(segments[2] ?? "").trim() || null
      : !isReservedWorkspaceRouteSegment(segments[1])
        ? String(segments[1] ?? "").trim() || null
        : null;
  return {
    kind: communitySlug ? "community" : "root",
    communitySlug,
  };
}

export function isLegacyWorkspaceRoutePath(
  pathname: string | null | undefined,
): boolean {
  return readLegacyWorkspaceRouteContext(pathname) !== null;
}

function normalizeDocsSlug(value: string | null | undefined): string | null {
  const slug = String(value ?? "")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join("/");
  return slug || null;
}

function buildDocsPath(docsSlug: string | null | undefined): string {
  const slug = normalizeDocsSlug(docsSlug);
  if (!slug) return "/docs";
  return `/docs/${slug.split("/").map(encodeURIComponent).join("/")}`;
}

function parseSettingsPage(value: string | null | undefined): SettingsPage {
  switch ((value ?? "").trim()) {
    case "profile":
      return "profile";
    case "account":
      return "account";
    case "billing":
      return "billing";
    case "partner":
    case "partners":
      return "billing";
    case "guide":
      return "guide";
    case "agent":
    case "integrations":
    case "skills":
      return "account";
    case "appearance":
      return "appearance";
    default:
      return "profile";
  }
}

function parseCommunityTabSegment(value: string | null | undefined): CommunityTab {
  switch ((value ?? "").trim()) {
    case "ai-feed":
      return "chat";
    // Nov 17: Home is /home (it was /agent) and Knowledge /knowledge (it was
    // /resources); the old words still open them.
    case "home":
      return "agent";
    case "knowledge":
      return "resources";
    default:
      return parseCommunityTab(value);
  }
}

export function parseAppRouteFromPathname(pathname: string): AppRoutePathState | null {
  const segments = splitPathSegments(pathname);
  if (segments.length === 0) {
    return {
      page: "landing",
      view: "home",
      settingsPage: "profile",
      communitySlug: null,
      communityTab: "chat",
    };
  }

  if (segments[0] === "onboarding" && segments.length === 1) {
    return {
      page: "onboarding",
      view: "home",
      settingsPage: "profile",
      communitySlug: null,
      communityTab: "chat",
    };
  }

  if (segments[0] === "discover") {
    return {
      page: "discover",
      view: "home",
      settingsPage: "profile",
      communitySlug: null,
      communityTab: "chat",
    };
  }

  if (segments[0] === "docs") {
    return {
      page: "docs",
      view: "home",
      settingsPage: "profile",
      communitySlug: null,
      communityTab: "chat",
      docsSlug: normalizeDocsSlug(segments.slice(1).join("/")),
    };
  }

  if (segments[0] === "workspace") {
    if (segments[1] === "community" && segments.length === 5 && segments[3] === "setup") {
      const slug = String(segments[2] ?? "").trim();
      if (!slug) return null;
      return {
        page: "community",
        view: "home",
        settingsPage: "profile",
        communitySlug: slug,
        communityTab: "settings",
        communitySettingsPane: "community",
      };
    }
    if (
      segments.length === 4 &&
      segments[2] === "setup" &&
      !isReservedWorkspaceRouteSegment(segments[1])
    ) {
      const slug = String(segments[1] ?? "").trim();
      if (!slug) return null;
      return {
        page: "community",
        view: "home",
        settingsPage: "profile",
        communitySlug: slug,
        communityTab: "settings",
        communitySettingsPane: "community",
      };
    }
    return {
      page: "landing",
      view: "home",
      settingsPage: "profile",
      communitySlug: null,
      communityTab: "chat",
    };
  }

  if (segments[0] === "settings") {
    return {
      page: "settings",
      view: "home",
      settingsPage: parseSettingsPage(segments[1] ?? null),
      ...(segments.length === 1 ? { settingsIndex: true } : {}),
      communitySlug: null,
      communityTab: "chat",
    };
  }

  if (
    segments[0] === "c" &&
    segments.length === 4 &&
    segments[2] === "onboarding" &&
    segments[3] === "preview"
  ) {
    const slug = String(segments[1] ?? "").trim() || null;
    if (!slug) return null;
    return {
      page: "community",
      view: "home",
      settingsPage: "profile",
      communitySlug: slug,
      communityTab: "chat",
      communityChannelSlug: null,
    };
  }

  // The community's list of channels and pages, the phone's middle tab
  // (/c/:slug/browse; it was /home until Nov 17, when Home took that name).
  if (segments[0] === "c" && segments.length === 3 && segments[2] === "browse") {
    const slug = String(segments[1] ?? "").trim() || null;
    if (!slug) return null;
    return {
      page: "community",
      view: "community_home",
      settingsPage: "profile",
      communitySlug: slug,
      communityTab: "chat",
      communityChannelSlug: null,
      communityResourceModuleId: null,
      communitySettingsPane: null,
    };
  }

  if (segments[0] === "c" && segments.length >= 3) {
    const slug = String(segments[1] ?? "").trim() || null;
    if (!slug) return null;
    const tabSegment = String(segments[2] ?? "").trim();
    const legacyAgentSettingsPane =
      tabSegment === "ai_agent"
        ? "agent"
        : null;
    const isLegacyFunnelSettingsRoute =
      tabSegment === "settings" && String(segments[3] ?? "").trim() === "funnel";
    const communityTab =
      tabSegment === "funnel" || isLegacyFunnelSettingsRoute
        ? "settings"
        : legacyAgentSettingsPane
          ? "settings"
          : parseCommunityTabSegment(tabSegment);
    const knowledgeView =
      communityTab === "resources" && KNOWLEDGE_VIEWS.has(String(segments[3] ?? ""))
        ? (segments[3] as CommunityKnowledgeView)
        : null;
    const communityResourceModuleId =
      communityTab === "resources" && !knowledgeView ? String(segments[3] ?? "").trim() || null : null;
    const communityLessonId = communityResourceModuleId ? readRouteId(segments[4]) : null;
    const communityChannelSlug =
      communityTab === "chat" ? String(segments[3] ?? "").trim().toLowerCase() || null : null;
    const communityThreadId = communityTab === "chat" && communityChannelSlug ? readRouteId(segments[4]) : null;
    const communityMembersView: CommunityMembersView | null =
      communityTab === "members" && segments[3] === "board" ? "board" : null;
    const communityMemberKey =
      communityTab === "members"
        ? readRouteId(communityMembersView ? segments[4] : segments[3])
        : null;
    const communityConversationId = communityTab === "inbox" ? readRouteId(segments[3]) : null;
    const communityEventKey = communityTab === "events" ? readRouteId(segments[3]) : null;
    const communityHomeView = communityTab === "agent" && segments[3] === "talk" ? "talk" : null;
    const communityPodSlug =
      communityTab === "pods" ? String(segments[3] ?? "").trim().toLowerCase() || null : null;
    const communitySettingsPane =
      communityTab === "settings"
        ? parseCommunitySettingsPane(legacyAgentSettingsPane ?? segments[3] ?? null)
        : null;
    return {
      page: "community",
      view: "home",
      settingsPage: "profile",
      communitySlug: slug,
      communityTab,
      communityChannelSlug,
      communityResourceModuleId,
      communityPodSlug,
      communitySettingsPane,
      ...(communityThreadId ? { communityThreadId } : {}),
      ...(communityLessonId ? { communityLessonId } : {}),
      ...(knowledgeView ? { communityKnowledgeView: knowledgeView } : {}),
      ...(communityMembersView ? { communityMembersView } : {}),
      ...(communityMemberKey ? { communityMemberKey } : {}),
      ...(communityConversationId ? { communityConversationId } : {}),
      ...(communityEventKey ? { communityEventKey } : {}),
      ...(communityHomeView ? { communityHomeView } : {}),
    };
  }

  return null;
}

export function deriveWebDestinationFromAppRoute(
  route: AppRoutePathState,
): WebDestination {
  switch (route.page) {
    case "landing":
      return { kind: "platform_entry" };
    case "onboarding":
      return { kind: "onboarding" };
    case "discover":
      return { kind: "discover" };
    case "docs":
      return { kind: "docs", slug: route.docsSlug ?? null };
    case "settings":
      return {
        kind: "global_settings",
        page: route.settingsPage,
        index: route.settingsIndex === true,
      };
    case "community": {
      const slug = String(route.communitySlug ?? "").trim();
      if (!slug) return { kind: "platform_entry" };
      if (route.view === "community_home") {
        return { kind: "community_home", slug };
      }
      switch (route.communityTab) {
        case "chat":
          return {
            kind: "community_chat",
            slug,
            channelSlug: route.communityChannelSlug ?? null,
          };
        case "resources":
          return {
            kind: "community_resources",
            slug,
            moduleId: route.communityResourceModuleId ?? null,
          };
        case "events":
          return { kind: "community_events", slug };
        case "pods":
          return { kind: "community_pods", slug, podSlug: route.communityPodSlug ?? null };
        case "members":
          return { kind: "community_members", slug };
        case "inbox":
          return { kind: "community_inbox", slug };
        case "discover":
          return { kind: "community_discover", slug };
        case "agent":
          return { kind: "community_agent", slug };
        case "settings":
          return {
            kind: "community_settings",
            slug,
            pane: parseCommunitySettingsPane(route.communitySettingsPane),
          };
        case "analytics":
          return { kind: "community_analytics", slug };
      }
    }
  }
}

function derivePublicWebDestination(
  route: Exclude<PublicRoute, { kind: "app" }>,
): WebDestination {
  switch (route.kind) {
    case "community_funnel":
      return { kind: "community_funnel", slug: route.slug };
  }
}

export function deriveWebDestination(params: {
  publicRoute: PublicRoute;
  appRoute: AppRoutePathState;
}): WebDestination {
  return params.publicRoute.kind === "app"
    ? deriveWebDestinationFromAppRoute(params.appRoute)
    : derivePublicWebDestination(params.publicRoute);
}

export function deriveWebDestinationFromPath(
  pathWithSearch: string,
): WebDestination | null {
  const publicRoute = parsePublicRouteFromPath(pathWithSearch);
  if (publicRoute.kind !== "app") return derivePublicWebDestination(publicRoute);
  const parsed = new URL(String(pathWithSearch || "/"), "http://local.arx");
  const stripped = stripShellVariantFromPathname(parsed.pathname || "/");
  const pathname = new URL(stripped, "http://local.arx").pathname || "/";
  const route = parseAppRouteFromPathname(pathname);
  return route ? deriveWebDestinationFromAppRoute(route) : null;
}

export function isWebCommunityDetailDestination(
  destination: WebDestination,
): boolean {
  switch (destination.kind) {
    case "community_chat":
    case "community_resources":
    case "community_events":
    case "community_pods":
    case "community_members":
    case "community_inbox":
    case "community_discover":
    case "community_agent":
    case "community_settings":
    case "community_analytics":
      return true;
    default:
      return false;
  }
}

export function isWebCommunityAppDestination(
  destination: WebDestination,
): boolean {
  return (
    destination.kind === "community_home" ||
    isWebCommunityDetailDestination(destination)
  );
}

export function webDestinationHasCommunityNavSelection(
  destination: WebDestination,
): boolean {
  switch (destination.kind) {
    case "community_funnel":
    case "community_chat":
    case "community_resources":
    case "community_events":
    case "community_pods":
    case "community_members":
    case "community_inbox":
    case "community_discover":
    case "community_agent":
    case "community_settings":
    case "community_analytics":
      return true;
    default:
      return false;
  }
}

export function parsePublicRouteFromPath(pathWithSearch: string): PublicRoute {
  const parsed = new URL(String(pathWithSearch || "/"), "http://local.arx");
  const stripped = stripShellVariantFromPathname(
    joinPathWithQueryAndHash(parsed.pathname || "/", parsed.search, parsed.hash),
  );
  const normalized = new URL(stripped, "http://local.arx");
  const path = normalized.pathname || "/";
  const segments = splitPathSegments(path);
  if (segments[0] === "c" && segments.length === 3 && segments[2] === "preview") {
    const slug = String(segments[1] ?? "").trim();
    if (slug) {
      // Retired draft preview URLs resolve to the canonical public entry.
      return { kind: "community_funnel", slug };
    }
  }
  if (segments[0] === "c" && segments.length === 2) {
    const slug = String(segments[1] ?? "").trim();
    if (slug) return { kind: "community_funnel", slug };
  }

  return { kind: "app" };
}

export function readPublicRouteFromLocation(): PublicRoute {
  return parsePublicRouteFromPath(
    joinPathWithQueryAndHash(
      window.location.pathname || "/",
      window.location.search,
      window.location.hash,
    ),
  );
}

export function readAppRouteFromLocation(): AppRouteState {
  const parsedPath = parseAppRouteFromPathname(stripShellVariantFromPathname(window.location.pathname || "/"));
  // Before Nov 17 Members opened over a channel as ?open=members; that link
  // now opens the Members page.
  // Before Nov 17 Inbox did the same with ?open=inbox, over any page.
  const openTag = new URLSearchParams(window.location.search).get("open");
  const fromPath = parsedPath?.page === "community" && (openTag === "members" || openTag === "inbox")
    && (openTag === "inbox" || parsedPath.communityTab === "chat")
    ? { ...withoutCommunityRouteDetails(parsedPath), communityTab: openTag as "members" | "inbox", communityChannelSlug: null }
    : parsedPath;
  if (fromPath) {
    return {
      page: fromPath.page,
      view: fromPath.view,
      settingsPage: fromPath.settingsPage,
      ...(fromPath.settingsIndex ? { settingsIndex: true } : {}),
      communitySlug: fromPath.communitySlug,
      communityTab: fromPath.communityTab,
      communityChannelSlug: fromPath.communityChannelSlug ?? null,
      communityResourceModuleId: fromPath.communityResourceModuleId ?? null,
      communityPodSlug: fromPath.communityPodSlug ?? null,
      communitySettingsPane: fromPath.communitySettingsPane ?? null,
      ...(fromPath.communityThreadId ? { communityThreadId: fromPath.communityThreadId } : {}),
      ...(fromPath.communityLessonId ? { communityLessonId: fromPath.communityLessonId } : {}),
      ...(fromPath.communityKnowledgeView ? { communityKnowledgeView: fromPath.communityKnowledgeView } : {}),
      ...(fromPath.communityMembersView ? { communityMembersView: fromPath.communityMembersView } : {}),
      ...(fromPath.communityMemberKey ? { communityMemberKey: fromPath.communityMemberKey } : {}),
      ...(fromPath.communityConversationId ? { communityConversationId: fromPath.communityConversationId } : {}),
      ...(fromPath.communityEventKey ? { communityEventKey: fromPath.communityEventKey } : {}),
      ...(fromPath.communityHomeView ? { communityHomeView: fromPath.communityHomeView } : {}),
      docsSlug: fromPath.docsSlug ?? null,
    };
  }

  return {
    page: "landing",
    view: "home",
    settingsPage: "profile",
    communitySlug: null,
    communityTab: "chat",
    docsSlug: null,
  };
}

// The details of a community page, on the end of its address. Only the page
// they belong to carries them: a thread on a channel, a lesson in a course,
// a view on Knowledge's shelf.
function appendCommunityRouteDetails(base: string, state: AppRoutePathState): string {
  if (state.communityTab === "chat") {
    const thread = readRouteId(state.communityThreadId);
    if (!thread) return base;
    const channel = String(state.communityChannelSlug ?? "").trim().toLowerCase();
    return `${base}${channel && channel !== "general" ? "" : "/general"}/${encodeURIComponent(thread)}`;
  }
  if (state.communityTab === "members") {
    const withView = state.communityMembersView === "board" ? `${base}/board` : base;
    const key = readRouteId(state.communityMemberKey);
    return key ? `${withView}/${encodeURIComponent(key)}` : withView;
  }
  if (state.communityTab === "inbox") {
    const conversation = readRouteId(state.communityConversationId);
    return conversation ? `${base}/${encodeURIComponent(conversation)}` : base;
  }
  if (state.communityTab === "events") {
    const event = readRouteId(state.communityEventKey);
    return event ? `${base}/${encodeURIComponent(event)}` : base;
  }
  if (state.communityTab === "agent") {
    return state.communityHomeView === "talk" ? `${base}/talk` : base;
  }
  if (state.communityTab === "resources") {
    const moduleId = String(state.communityResourceModuleId ?? "").trim();
    if (moduleId) {
      const lesson = readRouteId(state.communityLessonId);
      return lesson ? `${base}/${encodeURIComponent(lesson)}` : base;
    }
    const view = state.communityKnowledgeView;
    return view && KNOWLEDGE_VIEWS.has(view) ? `${base}/${view}` : base;
  }
  return base;
}

export function withoutCommunityRouteDetails(state: AppRoutePathState): AppRoutePathState {
  const { communityThreadId: _t, communityLessonId: _l, communityKnowledgeView: _v, communityMembersView: _mv, communityMemberKey: _m, communityConversationId: _c, communityEventKey: _e, communityHomeView: _h, ...base } = state;
  return base;
}

// One message's address: its thread, open in its channel or pod's room
// (/c/<slug>/chat/<channel>/<thread>). Without a thread, the room itself.
export function buildCommunityThreadPath(communitySlug: string | null | undefined, channelSlug: string | null | undefined, rootId: string | null | undefined): string | null {
  const room = buildCommunityTabPath(communitySlug, "chat", null, null, channelSlug);
  const thread = readRouteId(rootId);
  if (!room || !thread) return room;
  const route = parseAppRouteFromPathname(room);
  return route ? buildAppRoutePath({ ...route, communityThreadId: thread }) ?? room : room;
}

export function buildAppRoutePath(state: AppRoutePathState): string | null {
  if (state.page === "settings") {
    return state.settingsIndex
      ? buildSettingsIndexPath()
      : buildSettingsPath(state.settingsPage);
  }

  if (state.page === "discover") {
    return "/discover";
  }

  if (state.page === "community") {
    if (state.view === "community_home") {
      return buildCommunityHomePath(state.communitySlug);
    }
    const base = buildCommunityTabPath(
      state.communitySlug,
      state.communityTab,
      state.communityResourceModuleId,
      state.communitySettingsPane,
      state.communityChannelSlug,
      state.communityPodSlug,
    );
    return base ? appendCommunityRouteDetails(base, state) : base;
  }

  if (state.page === "docs") {
    return buildDocsPath(state.docsSlug);
  }

  if (state.page === "landing") {
    return "/";
  }

  if (state.page === "onboarding") {
    return "/onboarding";
  }

  const exhaustivePage: never = state.page;
  return exhaustivePage;
}

// An event's id in an address. One time of a repeating event is
// "<event>:<start>" and an address segment holds no colon, so it is written
// "<event>_<start>".
export function eventAddressKey(eventId: string): string {
  return String(eventId ?? "").replace(":", "_");
}

export function eventIdFromAddressKey(key: string | null | undefined): string | null {
  const value = readRouteId(key);
  return value ? value.replace("_", ":") : null;
}

// Desktop has no separate channel-list screen (/c/:slug/browse is phone-only);
// normalizing community_home -> home/chat on desktop keeps #General selected
// and subscribed instead of stranding desktop on an unselected skeleton feed.
export function normalizeAppRouteForShellVariant(
  route: AppRouteState,
  shellVariant: AppShellVariant,
): AppRouteState {
  if (
    shellVariant !== "mobile" &&
    route.page === "community" &&
    route.view === "community_home"
  ) {
    return {
      ...route,
      view: "home",
      communityTab: "chat",
    };
  }
  return route;
}
