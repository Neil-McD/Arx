import {
  startTransition,
  useCallback,
  useEffect,
  type MutableRefObject,
} from "react";

import type {
  AppPage,
  CommunitySettingsPane,
  CommunityTab,
} from "../../../../shared/appShellNavigation";
import { confirmDiscardUnsavedCommunitySettingsWeb } from "../../../../shared/communityUnsavedGuard";
import { isSettingsNavSnapshot } from "../../../../shared/navSnapshot";
import {
  buildCommunityTabPath,
  type AppShellVariant,
} from "../../../../shared/webAppRouteState";
import type { MobileOverlay } from "../components/webShellChromeShared";
import type { WebCommunityRecord } from "../webAppContracts";

export function useWebCommunityNavigationActions(params: {
  activePage: AppPage;
  communityTab: CommunityTab;
  mobileSettingsView: "index" | "detail";
  activeCommunity: WebCommunityRecord | null;
  selectedActiveCommunityId: string | null;
  selectedActiveCommunitySlug: string | null;
  communities: WebCommunityRecord[];
  shellVariant: AppShellVariant;
  communitySettingsDirtyRef: MutableRefObject<boolean>;
  communityAgentConfigDirtyRef: MutableRefObject<boolean>;
  syncCommunitySelection: (value: {
    communitySlug: string | null;
    communityId: string;
  }) => void;
  resolveKnownCommunitySlugById: (
    communityId: string,
  ) => string | null;
  setCommunitySettingsPane: (pane: CommunitySettingsPane) => void;
  setCommunityResourceModuleId: (value: null) => void;
  setMobileOverlay: (value: MobileOverlay) => void;
  applyCommunityShellState: (value: {
    communityTab: CommunityTab;
  }) => void;
  openCommunityTab: (
    slug: string,
    tab: CommunityTab,
    options: {
      pushSnapshot: boolean;
    },
  ) => void;
  navigateTo: (
    path: string,
    options?: { replace?: boolean },
  ) => void;
  pushNavSnapshot: () => void;
}) {
  const confirmCommunityChange = useCallback(
    (nextCommunityId: string) =>
      confirmDiscardUnsavedCommunitySettingsWeb({
        isCommunitySettingsDirty:
          params.communitySettingsDirtyRef.current,
        isCommunityAgentConfigDirty:
          params.communityAgentConfigDirtyRef.current,
        activeCommunityId: params.selectedActiveCommunityId,
        nextCommunityId,
        confirmDiscard: (message) => window.confirm(message),
      }),
    [
      params.communityAgentConfigDirtyRef,
      params.communitySettingsDirtyRef,
      params.selectedActiveCommunityId,
    ],
  );

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (
        !params.communitySettingsDirtyRef.current
        && !params.communityAgentConfigDirtyRef.current
      ) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [
    params.communityAgentConfigDirtyRef,
    params.communitySettingsDirtyRef,
  ]);

  const handleSelectActiveCommunity = useCallback(
    (community: WebCommunityRecord): boolean => {
      if (!confirmCommunityChange(community.id)) return false;
      params.syncCommunitySelection({
        communitySlug: (community.slug ?? "").trim() || null,
        communityId: community.id,
      });
      return true;
    },
    [confirmCommunityChange, params.syncCommunitySelection],
  );

  const handleSelectCommunitySettingsPane = useCallback(
    (
      pane: CommunitySettingsPane,
      options?: { replace?: boolean },
    ) => {
      const slug = String(
        params.selectedActiveCommunitySlug ??
          params.activeCommunity?.slug ??
          "",
      ).trim();
      const alreadyInSettings = isSettingsNavSnapshot({
        page: params.activePage,
        communityTab: params.communityTab,
      });
      if (!slug) {
        params.setCommunitySettingsPane(pane);
        return;
      }
      if (!alreadyInSettings) {
        params.pushNavSnapshot();
      }
      const path = buildCommunityTabPath(
        slug,
        "settings",
        null,
        pane,
      );
      if (path) {
        // Stay inside one unified Settings surface without an urgent
        // setCommunitySettingsPane ahead of navigateTo (which briefly rewrote
        // the URL back to /settings/<page> before activePage updated). On phone,
        // drilling from the Settings index into a detail pane still pushes so
        // system swipe-back returns to the index.
        const shouldReplace =
          Boolean(options?.replace) ||
          (alreadyInSettings &&
            !(
              params.shellVariant === "mobile" &&
              params.mobileSettingsView === "index"
            ));
        params.navigateTo(path, shouldReplace ? { replace: true } : {});
      }
    },
    [
      params.activeCommunity?.slug,
      params.activePage,
      params.communityTab,
      params.mobileSettingsView,
      params.navigateTo,
      params.pushNavSnapshot,
      params.selectedActiveCommunitySlug,
      params.setCommunitySettingsPane,
      params.shellVariant,
    ],
  );

  const handleSelectCommunityTab = useCallback(
    (tab: CommunityTab) => {
      params.setCommunityResourceModuleId(null);
      const slug = String(
        params.selectedActiveCommunitySlug ??
          params.activeCommunity?.slug ??
          "",
      ).trim();
      const alreadyInSettings = isSettingsNavSnapshot({
        page: params.activePage,
        communityTab: params.communityTab,
      });
      if (slug) {
        params.openCommunityTab(slug, tab, {
          pushSnapshot: tab === "settings" && !alreadyInSettings,
        });
        return;
      }
      startTransition(() => {
        params.applyCommunityShellState({ communityTab: tab });
      });
    },
    [
      params.activeCommunity?.slug,
      params.activePage,
      params.applyCommunityShellState,
      params.communityTab,
      params.openCommunityTab,
      params.selectedActiveCommunitySlug,
      params.setCommunityResourceModuleId,
    ],
  );

  const handleSelectCommunityTabFromMobile = useCallback(
    (tab: CommunityTab) => {
      params.setMobileOverlay(null);
      params.setCommunityResourceModuleId(null);
      const slug = String(
        params.selectedActiveCommunitySlug ??
          params.activeCommunity?.slug ??
          "",
      ).trim();
      const path = buildCommunityTabPath(slug, tab);
      if (path) {
        params.navigateTo(path);
        return;
      }
      handleSelectCommunityTab(tab);
    },
    [
      handleSelectCommunityTab,
      params.activeCommunity?.slug,
      params.navigateTo,
      params.selectedActiveCommunitySlug,
      params.setCommunityResourceModuleId,
      params.setMobileOverlay,
    ],
  );

  return {
    handleSelectActiveCommunity,
    handleSelectCommunitySettingsPane,
    handleSelectCommunityTab,
    handleSelectCommunityTabFromMobile,
  };
}
