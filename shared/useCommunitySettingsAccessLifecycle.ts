import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { AppPage, CommunityTab } from "./appShellNavigation";
import { resolveAuthSubject, type AuthSessionLike } from "./authSession";
import type { CommunityAccess } from "./communityTypes";

export function useCommunitySettingsAccessLifecycle<SessionT>(params: {
  activePage: AppPage;
  communityTab: CommunityTab;
  session: SessionT | null;
  activeCommunityId: string | null;
  activeCommunityAccess: CommunityAccess | null;
  resetCommunitySettingsSelection: (communityId: string | null) => void;
  loadCommunitySettings: (args: {
    communityId: string;
    session: SessionT;
    shouldIgnore: () => boolean;
  }) => Promise<void>;
  loadCommunityMemberSettings: (args: {
    communityId: string;
    session: SessionT;
  }) => Promise<void>;
  setCommunityMemberMuted: Dispatch<SetStateAction<boolean>>;
}) {
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = params.session
    ? resolveAuthSubject(params.session as AuthSessionLike)
    : null;

  useEffect(() => {
    params.resetCommunitySettingsSelection(params.activeCommunityId);
  }, [params.activeCommunityId, params.resetCommunitySettingsSelection]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!sessionIdentity || !session || !params.activeCommunityId) {
      params.setCommunityMemberMuted(false);
      return;
    }
    if (!(params.activeCommunityAccess?.can_enter_community ?? params.activeCommunityAccess?.can_view)) return;
    void params.loadCommunityMemberSettings({
      communityId: params.activeCommunityId,
      session,
    });
  }, [
    sessionIdentity,
    params.activeCommunityId,
    params.activeCommunityAccess?.can_enter_community,
    params.activeCommunityAccess?.can_view,
    params.loadCommunityMemberSettings,
  ]);

  useEffect(() => {
    const needsSettingsSnapshot =
      params.activePage === "community" &&
      params.communityTab === "settings";
    if (!needsSettingsSnapshot) return;
    const session = sessionRef.current;
    if (!sessionIdentity || !session || !params.activeCommunityId) return;
    if (!params.activeCommunityAccess?.can_manage_members) return;

    let cancelled = false;
    void params.loadCommunitySettings({
      communityId: params.activeCommunityId,
      session,
      shouldIgnore: () => cancelled,
    });
    return () => {
      cancelled = true;
    };
  }, [
    params.activePage,
    params.communityTab,
    sessionIdentity,
    params.activeCommunityId,
    params.activeCommunityAccess?.can_manage_members,
    params.loadCommunitySettings,
  ]);
}
