import { useCallback } from "react";

import { deriveOpenDiscoverTransition } from "../../../../shared/appNavTransitions";
import type {
  AppPage,
  AppView,
} from "../../../../shared/appShellNavigation";

export function useWebShellActionController(params: {
  activePage: AppPage;
  activeCommunitySlug: string | null;
  selectedActiveCommunitySlug: string | null;
  isAuthenticated: boolean;
  goBack: (options?: { skipSettings?: boolean }) => boolean;
  openCommunityChat: (
    communitySlug: string,
    opts?: { pushSnapshot?: boolean },
  ) => void;
  resolveAndEnterMemberDestination: (options: {
    replace: true;
  }) => Promise<boolean>;
  navigateTo: (
    path: string,
    options?: { replace?: boolean },
  ) => void;
  pushNavSnapshot: () => void;
  setActivePage: (page: AppPage) => void;
  setActiveView: (view: AppView) => void;
}) {
  const exitToCommunityFallback = useCallback(() => {
    const communitySlug = String(
      params.selectedActiveCommunitySlug ??
        params.activeCommunitySlug ??
        "",
    ).trim();
    if (communitySlug) {
      // Backing out must never push the page being left (e.g. Settings) back
      // onto the navigation stack.
      params.openCommunityChat(communitySlug, { pushSnapshot: false });
      return;
    }
    if (params.isAuthenticated) {
      void params
        .resolveAndEnterMemberDestination({ replace: true })
        .then((entered) => {
          if (!entered) {
            params.navigateTo("/discover", { replace: true });
          }
        });
      return;
    }
    params.navigateTo("/discover", { replace: true });
  }, [
    params.activeCommunitySlug,
    params.isAuthenticated,
    params.navigateTo,
    params.openCommunityChat,
    params.resolveAndEnterMemberDestination,
    params.selectedActiveCommunitySlug,
  ]);

  const handleTopbarBackToCommunity = useCallback(() => {
    if (params.goBack()) return;
    exitToCommunityFallback();
  }, [exitToCommunityFallback, params.goBack]);

  const handleTopbarBackFromSettings = useCallback(() => {
    if (params.goBack({ skipSettings: true })) return;
    exitToCommunityFallback();
  }, [exitToCommunityFallback, params.goBack]);

  const handleOpenDiscover = useCallback(() => {
    const transition = deriveOpenDiscoverTransition({
      activePage: params.activePage,
    });
    if (transition.shouldPushSnapshot) params.pushNavSnapshot();
    params.setActiveView(transition.nextView);
    params.setActivePage(transition.nextPage);
  }, [
    params.activePage,
    params.pushNavSnapshot,
    params.setActivePage,
    params.setActiveView,
  ]);

  return {
    handleTopbarBackFromSettings,
    handleTopbarBackFromPublicFunnel: () => {
      void params.goBack();
    },
    handleTopbarBackToCommunity,
    handleOpenDiscover,
  };
}
