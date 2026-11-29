import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { AppPage, CommunitySettingsPane, CommunityTab } from "./appShellNavigation";
import { resolveAuthPresentationIdentity, type AuthSessionLike } from "./authSession";

export function useCommunityAgentConfigLifecycle<SessionT>(params: {
  activePage: AppPage;
  communityTab: CommunityTab;
  communitySettingsPane: CommunitySettingsPane;
  session: SessionT | null;
  activeCommunityId: string | null;
  canManageMembersActiveCommunity: boolean;
  loadCommunityAgentConfig: (communityId: string, session: SessionT) => Promise<void>;
  communityAgentConfigLoadedCommunityIdRef: MutableRefObject<string | null>;
  setCommunityAgentConfigError: Dispatch<SetStateAction<string | null>>;
}) {
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = resolveAuthPresentationIdentity(params.session as AuthSessionLike);

  useEffect(() => {
    if (
      params.activePage !== "community"
      || params.communityTab !== "settings"
      || params.communitySettingsPane !== "agent"
    ) return;
    const session = sessionRef.current;
    if (!sessionIdentity || !session || !params.activeCommunityId || !params.canManageMembersActiveCommunity) {
      params.setCommunityAgentConfigError(null);
      params.communityAgentConfigLoadedCommunityIdRef.current = null;
      return;
    }
    const communityId = params.activeCommunityId;
    if (params.communityAgentConfigLoadedCommunityIdRef.current === communityId) return;
    void params.loadCommunityAgentConfig(communityId, session);
  }, [
    params.activePage,
    params.communityTab,
    params.communitySettingsPane,
    sessionIdentity,
    params.activeCommunityId,
    params.canManageMembersActiveCommunity,
    params.loadCommunityAgentConfig,
    params.communityAgentConfigLoadedCommunityIdRef,
    params.setCommunityAgentConfigError,
  ]);
}
