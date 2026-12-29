import {
  useCallback,
  type MutableRefObject,
} from "react";

import type { AuthSession } from "../auth";
import type { AppView, CommunityTab } from "../../../../shared/appShellNavigation";

export function useWebJoinedCommunityEntryAction(params: {
  session: AuthSession | null;
  sessionRef: MutableRefObject<AuthSession | null>;
  resolveKnownCommunitySlugById: (
    communityId: string,
  ) => string | null;
  syncCommunitySelection: (value: {
    communityId: string;
    communitySlug: string | null;
  }) => void;
  setPublicRoute: (route: { kind: "app" }) => void;
  applyAppRouteState: (route: {
    page: "community";
    view: AppView;
    settingsPage: "profile";
    communitySlug: string | null;
    communityTab: CommunityTab;
  }) => void;
  loadCommunities: (session: AuthSession) => Promise<void>;
}) {
  return useCallback(
    (options: {
      communityId: string;
      communitySlug?: string | null;
      communityTab?: CommunityTab;
    }) => {
      const communityId = String(
        options.communityId ?? "",
      ).trim();
      if (!communityId) return;
      const slug =
        String(options.communitySlug ?? "").trim() ||
        params.resolveKnownCommunitySlugById(communityId);

      params.syncCommunitySelection({
        communityId,
        communitySlug: slug || null,
      });
      params.setPublicRoute({ kind: "app" });
      params.applyAppRouteState({
        page: "community",
        view: "home",
        settingsPage: "profile",
        communitySlug: slug || null,
        communityTab: options.communityTab ?? "agent",
      });

      const session = params.sessionRef.current ?? params.session;
      if (session) {
        void params.loadCommunities(session).catch(() => {
          // Route entry remains responsive if the refresh fails.
        });
      }
    },
    [
      params.loadCommunities,
      params.resolveKnownCommunitySlugById,
      params.session,
      params.sessionRef,
      params.applyAppRouteState,
      params.setPublicRoute,
      params.syncCommunitySelection,
    ],
  );
}
