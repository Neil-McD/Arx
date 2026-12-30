import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";

import type { AuthSession } from "../auth";
import type { StripeConnectReturn } from "../../../../shared/accountCommerce";
import type {
  AppPage,
  AppView,
  CommunitySettingsPane,
  CommunityTab,
  SettingsPage,
} from "../../../../shared/appShellNavigation";
import {
  formatBackTargetLabel,
  isSettingsNavSnapshot,
  popDistinctNavSnapshot,
  pushUniqueNavSnapshot,
} from "../../../../shared/navSnapshot";
import { resolveAuthSubject } from "../../../../shared/authSession";
import { carryRouteDetails, withCommunityAddress } from "../../../../shared/routeDetails";
import { isPhoneViewport, isStandaloneWebApp } from "../../../../shared/browserRuntimeMode";
import { hasOAuthCallbackParamsInLocation } from "../../../../shared/cloudPkce";
import {
  STANDALONE_APP_LAUNCH_SEARCH_PARAM,
  STANDALONE_APP_LAUNCH_SEARCH_VALUE,
  applyShellVariantToAppPath,
  applyShellVariantToKnownPath,
  buildAppRoutePath,
  buildCommunityFunnelPath,
  buildSettingsPath,
  normalizeAppRouteForShellVariant,
  readAppRouteFromLocation,
  readLegacyWorkspaceRouteContext,
  readPublicRouteFromLocation,
  readShellVariantFromPathname,
  type AppRouteState,
  type AppShellVariant,
  type PublicRoute,
} from "../../../../shared/webAppRouteState";
import type { WebNavSnapshot } from "../webAppContracts";
import { useWebPathRouteLifecycle } from "./useWebPathRouteLifecycle";

type MemberEntryActions = {
  resolveAndEnter: (options?: {
    session?: AuthSession | null;
    communitySlug?: string | null;
    replace?: boolean;
  }) => Promise<boolean>;
};

export function useWebShellNavigationController(params: {
  session: AuthSession | null;
  isAuthBootstrapComplete: boolean;
  publicRoute: PublicRoute;
  setPublicRoute: Dispatch<SetStateAction<PublicRoute>>;
  shellVariant: AppShellVariant;
  setShellVariant: Dispatch<SetStateAction<AppShellVariant>>;
  activePage: AppPage;
  setActivePage: Dispatch<SetStateAction<AppPage>>;
  activeView: AppView;
  setActiveView: Dispatch<SetStateAction<AppView>>;
  settingsPage: SettingsPage;
  setSettingsPage: Dispatch<SetStateAction<SettingsPage>>;
  mobileSettingsView: "index" | "detail";
  setMobileSettingsView: Dispatch<SetStateAction<"index" | "detail">>;
  selectedProductDocSlug: string | null;
  setSelectedProductDocSlug: Dispatch<SetStateAction<string | null>>;
  selectedActiveCommunitySlug: string | null;
  selectedActiveCommunityId: string | null;
  resolveKnownCommunitySlugById: (id: string) => string | null;
  communityTab: CommunityTab;
  communityChannelSlug: string | null;
  setCommunityChannelSlug: Dispatch<SetStateAction<string | null>>;
  communityResourceModuleId: string | null;
  setCommunityResourceModuleId: Dispatch<SetStateAction<string | null>>;
  communityPodSlug: string | null;
  setCommunityPodSlug: Dispatch<SetStateAction<string | null>>;
  communitySettingsPane: CommunitySettingsPane;
  setCommunitySettingsPane: Dispatch<SetStateAction<CommunitySettingsPane>>;
  applyCommunityShellState: (options: {
    communitySlug?: string | null;
    communityTab?: CommunityTab;
    communityChannelSlug?: string | null;
  }) => void;
  setStripeConnectReturn: Dispatch<SetStateAction<StripeConnectReturn | null>>;
}) {
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const memberEntryActionsRef = useRef<MemberEntryActions>({
    resolveAndEnter: async () => false,
  });
  const navStackRef = useRef<WebNavSnapshot[]>([]);
  const legacyWorkspaceRedirectRef = useRef<string | null>(null);

  const applyAppRouteState = useCallback((nextAppRoute: AppRouteState) => {
    const current = paramsRef.current;
    const communitySlug =
      String(nextAppRoute.communitySlug ?? "").trim() || null;
    current.setActivePage(nextAppRoute.page);
    current.setActiveView(nextAppRoute.view);
    current.setSettingsPage(nextAppRoute.settingsPage);
    current.setMobileSettingsView(
      nextAppRoute.page === "settings" && nextAppRoute.settingsIndex
        ? "index"
        : "detail",
    );
    if (nextAppRoute.page === "docs") {
      current.setSelectedProductDocSlug(nextAppRoute.docsSlug ?? null);
    }
    if (nextAppRoute.page === "community") {
      current.applyCommunityShellState({
        communitySlug,
        communityTab: nextAppRoute.communityTab,
        communityChannelSlug:
          nextAppRoute.communityTab === "chat"
            ? nextAppRoute.communityChannelSlug ?? null
            : null,
      });
      current.setCommunityResourceModuleId(
        nextAppRoute.communityTab === "resources"
          ? nextAppRoute.communityResourceModuleId ?? null
          : null,
      );
      current.setCommunityPodSlug(
        nextAppRoute.communityTab === "pods"
          ? nextAppRoute.communityPodSlug ?? null
          : null,
      );
      current.setCommunitySettingsPane(
        nextAppRoute.communityTab === "settings"
          ? nextAppRoute.communitySettingsPane ?? "community"
          : "community",
      );
      return;
    }
    current.setCommunityChannelSlug(null);
    current.setCommunityResourceModuleId(null);
    current.setCommunityPodSlug(null);
    current.setCommunitySettingsPane("community");
  }, []);

  const applyLocationToState = useCallback(() => {
    const current = paramsRef.current;
    const nextShellVariant = isPhoneViewport()
      ? "mobile"
      : readShellVariantFromPathname(window.location.pathname || "/");
    const nextPublicRoute = readPublicRouteFromLocation();
    const rawNextAppRoute =
      nextPublicRoute.kind === "app" ? readAppRouteFromLocation() : null;
    const nextAppRoute = rawNextAppRoute
      ? normalizeAppRouteForShellVariant(rawNextAppRoute, nextShellVariant)
      : null;
    startTransition(() => {
      current.setShellVariant(nextShellVariant);
      current.setPublicRoute(nextPublicRoute);
      if (nextAppRoute) {
        applyAppRouteState(nextAppRoute);
      }
    });
    return nextPublicRoute;
  }, [applyAppRouteState]);

  const navigateTo = useCallback(
    (
      path: string,
      options: { replace?: boolean; state?: unknown } = {},
    ): void => {
      const nextPath = applyShellVariantToKnownPath(
        path,
        paramsRef.current.shellVariant,
      );
      const historyState = options.state ?? {};
      if (options.replace) {
        window.history.replaceState(historyState, document.title, nextPath);
      } else {
        window.history.pushState(historyState, document.title, nextPath);
      }
      applyLocationToState();
    },
    [applyLocationToState],
  );

  const readCurrentRoutePath = useCallback(
    () => `${window.location.pathname}${window.location.search}` || "/",
    [],
  );
  const readCurrentPathname = useCallback(
    () => window.location.pathname || "/",
    [],
  );
  const buildCurrentAppRoutePath = useCallback((): string | null => {
    const current = paramsRef.current;
    return (
      applyShellVariantToAppPath(
        buildAppRoutePath({
          page: current.activePage,
          view: current.activeView,
          settingsPage: current.settingsPage,
          settingsIndex:
            current.activePage === "settings" &&
            current.shellVariant === "mobile" &&
            current.mobileSettingsView === "index",
          communitySlug: current.selectedActiveCommunitySlug,
          communityTab: current.communityTab,
          communityChannelSlug:
            current.activePage === "community" && current.communityTab === "chat"
              ? current.communityChannelSlug
              : null,
          communityResourceModuleId:
            current.activePage === "community" &&
            current.communityTab === "resources"
              ? current.communityResourceModuleId
              : null,
          communityPodSlug:
            current.activePage === "community" &&
            current.communityTab === "pods"
              ? current.communityPodSlug
              : null,
          communitySettingsPane:
            current.activePage === "community" &&
            current.communityTab === "settings"
              ? current.communitySettingsPane
              : null,
          docsSlug:
            current.activePage === "docs"
              ? current.selectedProductDocSlug
              : null,
        }) ?? "",
        current.shellVariant,
      ) || null
    );
  }, []);
  const pushNavSnapshot = useCallback(() => {
    const current = paramsRef.current;
    const path = readCurrentRoutePath();
    const snapshot: WebNavSnapshot = {
      page: current.activePage,
      view: current.activeView,
      settingsPage: current.settingsPage,
      communityId: current.selectedActiveCommunityId,
      communitySlug: current.selectedActiveCommunitySlug,
      communityTab: current.communityTab,
      routePath: carryRouteDetails(buildCurrentAppRoutePath() ?? path, path),
    };
    pushUniqueNavSnapshot(navStackRef.current, snapshot);
  }, [buildCurrentAppRoutePath, readCurrentRoutePath]);
  const openGlobalSettings = useCallback(
    (page: SettingsPage): void => {
      const current = paramsRef.current;
      if (current.activePage === "settings" && current.settingsPage === page) {
        return;
      }
      const alreadyInSettings = isSettingsNavSnapshot({
        page: current.activePage,
        communityTab: current.communityTab,
      });
      if (!alreadyInSettings) pushNavSnapshot();
      // Switching inside the unified Settings surface (Personal <-> Community)
      // replaces in place so Back leaves Settings in one step.
      navigateTo(
        buildSettingsPath(page),
        alreadyInSettings ? { replace: true } : {},
      );
    },
    [navigateTo, pushNavSnapshot],
  );
  const goBack = useCallback(
    (options?: { skipSettings?: boolean }): boolean => {
      const snapshot = popDistinctNavSnapshot(
        navStackRef.current,
        readCurrentRoutePath(),
        options?.skipSettings ? { skip: isSettingsNavSnapshot } : undefined,
      );
      if (!snapshot) return false;
      const current = snapshot.communityId && paramsRef.current.resolveKnownCommunitySlugById(snapshot.communityId);
      const target = current && snapshot.communitySlug
        ? withCommunityAddress(snapshot.routePath, snapshot.communitySlug, current)
        : snapshot.routePath;
      navigateTo(target || "/", { replace: true });
      return true;
    },
    [navigateTo, readCurrentRoutePath],
  );

  const sessionIdentity = resolveAuthSubject(params.session);

  useEffect(() => {
    const current = paramsRef.current;
    if (
      !current.isAuthBootstrapComplete ||
      current.publicRoute.kind !== "app"
    ) {
      return;
    }
    const pathname = window.location.pathname || "/";
    const legacyContext = readLegacyWorkspaceRouteContext(pathname);
    if (!legacyContext) return;
    const redirectKey = `${sessionIdentity ?? "signed-out"}:${pathname}`;
    if (legacyWorkspaceRedirectRef.current === redirectKey) return;
    legacyWorkspaceRedirectRef.current = redirectKey;

    if (!current.session) {
      navigateTo(
        legacyContext.communitySlug
          ? buildCommunityFunnelPath(legacyContext.communitySlug) ?? "/"
          : "/",
        { replace: true },
      );
      return;
    }
    let cancelled = false;
    void memberEntryActionsRef.current
      .resolveAndEnter({
        session: current.session,
        communitySlug: legacyContext.communitySlug,
        replace: true,
      })
      .then((entered) => {
        if (cancelled || entered) return;
        navigateTo(
          legacyContext.communitySlug
            ? buildCommunityFunnelPath(legacyContext.communitySlug) ??
                "/discover"
            : "/discover",
          { replace: true },
        );
      });
    return () => {
      cancelled = true;
    };
  }, [
    navigateTo,
    params.isAuthBootstrapComplete,
    params.publicRoute.kind,
    sessionIdentity,
  ]);

  // A phone that opened an ordinary link: its address says /m/..., like every
  // page it goes to next, so back, forward and reload stay in the phone layout.
  useEffect(() => {
    if (!isPhoneViewport()) return;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const next = applyShellVariantToKnownPath(current, "mobile");
    if (next === current) return;
    window.history.replaceState(window.history.state ?? {}, document.title, next);
  }, []);

  useEffect(() => {
    if (!isStandaloneWebApp()) return;
    const currentUrl = new URL(window.location.href);
    if (
      currentUrl.searchParams.get(STANDALONE_APP_LAUNCH_SEARCH_PARAM) !==
      STANDALONE_APP_LAUNCH_SEARCH_VALUE
    ) {
      return;
    }
    currentUrl.searchParams.delete(STANDALONE_APP_LAUNCH_SEARCH_PARAM);
    const nextPath =
      `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}` || "/";
    window.history.replaceState(
      window.history.state ?? {},
      document.title,
      nextPath,
    );
  }, []);

  useWebPathRouteLifecycle({
    publicRouteKind: params.publicRoute.kind,
    activePage: params.activePage,
    activeView: params.activeView,
    settingsPage: params.settingsPage,
    settingsIndex:
      params.activePage === "settings" &&
      params.shellVariant === "mobile" &&
      params.mobileSettingsView === "index",
    activeCommunitySlug: params.selectedActiveCommunitySlug,
    communityTab: params.communityTab,
    communityChannelSlug: params.communityChannelSlug,
    communityResourceModuleId: params.communityResourceModuleId,
    communityPodSlug: params.communityPodSlug,
    communitySettingsPane: params.communitySettingsPane,
    docsSlug:
      params.activePage === "docs" ? params.selectedProductDocSlug : null,
    applyLocationToState,
    setStripeConnectReturn: params.setStripeConnectReturn,
    buildAppRoutePath: (state) =>
      applyShellVariantToAppPath(
        buildAppRoutePath(state) ?? "",
        params.shellVariant,
      ) || null,
  });

  const isLikelyMobileDevice = useMemo(() => {
    if (typeof navigator === "undefined") return false;
    const userAgent = navigator.userAgent || "";
    const platform = navigator.platform || "";
    return (
      /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(
        userAgent,
      ) ||
      (/iPad|Macintosh/i.test(platform) && navigator.maxTouchPoints > 1)
    );
  }, []);

  useEffect(() => {
    if (params.shellVariant !== "standard" || !isLikelyMobileDevice) return;
    if (hasOAuthCallbackParamsInLocation()) return;
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const nextPath = applyShellVariantToKnownPath(currentPath, "mobile");
    if (!nextPath || nextPath === currentPath) return;
    window.history.replaceState(
      window.history.state ?? {},
      document.title,
      nextPath,
    );
    applyLocationToState();
  }, [applyLocationToState, isLikelyMobileDevice, params.shellVariant]);

  if (!params.session) navStackRef.current = [];
  const backTargetSnapshot =
    [...navStackRef.current].reverse()[0] ?? null;

  return {
    memberEntryActionsRef,
    navigateTo,
    applyAppRouteState,
    applyLocationToState,
    readCurrentPathname,
    buildCurrentAppRoutePath,
    pushNavSnapshot,
    openGlobalSettings,
    goBack,
    backTargetSnapshot,
    backTargetLabel: backTargetSnapshot
      ? formatBackTargetLabel(backTargetSnapshot)
      : null,
  };
}
