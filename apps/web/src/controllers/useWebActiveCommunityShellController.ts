import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  deriveCommunityAccessCapabilities,
  deriveCommunityActionGuards,
  deriveCommunityNavVisibility,
  deriveCommunitySettingsLayer,
} from "../../../../shared/communityAccessViewModel";
import {
  createCommunityAccessResolutionState,
  reduceCommunityAccessResolution,
  scopeCommunityAccessResolution,
} from "../../../../shared/communityAccessResolution";
import type {
  CommunityAccess,
  CommunityPresenceSummary,
} from "../../../../shared/communityTypes";
import { COMMUNITY_PRESENCE_HEARTBEAT_INTERVAL_MS } from "../../../../shared/communityPresenceContract";
import { fetchCloudMyCommunityAccessById } from "../../../../shared/cloudCommunityAccessGateway";
import {
  refreshCloudCommunityPresence,
} from "../../../../shared/cloudPublicFunnelGateway";
import {
  resolveAuthPresentationIdentity,
  resolveAuthSubject,
  type AuthSessionLike,
} from "../../../../shared/authSession";
import { useLiveQuery } from "../../../../shared/liveQuery";
import { reuseEquivalentValue } from "../../../../shared/reuseEquivalentValue";
import {
  canPreviewAsMember,
  memberPreviewAccess,
  readMemberPreviewCommunityId,
  writeMemberPreview,
} from "../../../../shared/communityMemberPreview";
import { useResumeEpochEffect } from "../../../../shared/useResumeEpochEffect";

type ScopedPresenceSummary = {
  communityId: string;
  sessionIdentity: string;
  summary: CommunityPresenceSummary | null;
  status: "pending" | "resolved" | "failed";
};

export function useWebActiveCommunityShellController<SessionT>(params: {
  activeCommunityId: string | null;
  communityOpen: boolean;
  foregroundEpoch: number;
  session: SessionT | null;
  ensureSession: (session?: SessionT | null) => Promise<SessionT | null>;
  resumeEpoch: number;
}) {
  const [communityAccessResolution, dispatchCommunityAccessResolution] = useReducer(
    reduceCommunityAccessResolution<CommunityAccess>,
    undefined,
    createCommunityAccessResolutionState<CommunityAccess>,
  );
  const [activeCommunityPresenceSummaryState, setActiveCommunityPresenceSummaryState] =
    useState<ScopedPresenceSummary | null>(null);
  const accessRequestIdRef = useRef(0);
  const activeCommunityIdRef = useRef(params.activeCommunityId);
  const sessionRef = useRef(params.session);
  const accessSessionIdentityRef = useRef<string | null>(null);
  const refreshPresenceRef = useRef<(reason: "resume" | "entry") => void>(() => {});
  const sessionIdentity = resolveAuthPresentationIdentity(params.session as AuthSessionLike);
  activeCommunityIdRef.current = params.activeCommunityId;
  sessionRef.current = params.session;

  const reloadActiveCommunityAccess = useCallback(async (communityId: string, session: SessionT): Promise<void> => {
    const requestedCommunityId = String(communityId ?? "").trim();
    if (!requestedCommunityId) return;
    if (String(activeCommunityIdRef.current ?? "").trim() !== requestedCommunityId) return;
    const requestId = (accessRequestIdRef.current += 1);
    dispatchCommunityAccessResolution({
      type: "begin",
      communityId: requestedCommunityId,
      requestId,
    });
    try {
      const usableSession = await params.ensureSession(session);
      if (!usableSession) {
        throw new Error("session_unavailable");
      }
      const row = await fetchCloudMyCommunityAccessById<SessionT, CommunityAccess>({
        session: usableSession,
        communityId: requestedCommunityId,
      });
      if (activeCommunityIdRef.current !== requestedCommunityId) return;
      dispatchCommunityAccessResolution({
        type: "resolve",
        communityId: requestedCommunityId,
        requestId,
        access: row ?? null,
      });
    } catch {
      if (activeCommunityIdRef.current !== requestedCommunityId) return;
      dispatchCommunityAccessResolution({
        type: "fail",
        communityId: requestedCommunityId,
        requestId,
        error: "We couldn't verify your access to this community. Check your connection and retry.",
      });
    }
  }, [params.ensureSession]);

  useEffect(() => {
    if (!sessionIdentity || !params.activeCommunityId) {
      accessSessionIdentityRef.current = null;
      const requestId = (accessRequestIdRef.current += 1);
      dispatchCommunityAccessResolution({
        type: "reset",
        requestId,
      });
      return;
    }
    if (accessSessionIdentityRef.current !== sessionIdentity) {
      const requestId = (accessRequestIdRef.current += 1);
      dispatchCommunityAccessResolution({
        type: "reset",
        requestId,
      });
    }
    accessSessionIdentityRef.current = sessionIdentity;
    const communityId = params.activeCommunityId;
    const currentSession = sessionRef.current;
    if (!currentSession) return;
    void reloadActiveCommunityAccess(communityId, currentSession);
  }, [sessionIdentity, params.activeCommunityId, reloadActiveCommunityAccess]);

  useResumeEpochEffect(params.resumeEpoch, () => {
    const communityId = String(activeCommunityIdRef.current ?? "").trim();
    const currentSession = sessionRef.current;
    if (!sessionIdentity || !communityId || !currentSession) return;
    void reloadActiveCommunityAccess(communityId, currentSession);
  });

  useEffect(() => {
    if (!sessionIdentity || !params.activeCommunityId) {
      refreshPresenceRef.current = () => {};
      setActiveCommunityPresenceSummaryState(null);
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const IDLE_PAUSE_MS = 3 * 60_000;
    let lastInteractionAt = Date.now();
    let pausedForIdle = false;
    const communityId = String(params.activeCommunityId ?? "").trim();
    // A background tab, a reconnect or a periodic lease renewal alone
    // cannot establish a return. Carry an actual entry through a failed request.
    let pendingVisit = params.communityOpen;
    setActiveCommunityPresenceSummaryState({
      communityId,
      sessionIdentity,
      summary: null,
      status: "pending",
    });
    const tick = async (reason: "entry" | "interval" | "resume") => {
      if (reason === "entry" && params.communityOpen) pendingVisit = true;
      if (cancelled || inFlight || document.visibilityState !== "visible") return;
      if (reason === "interval" && Date.now() - lastInteractionAt > IDLE_PAUSE_MS) {
        pausedForIdle = true;
        return;
      }
      pausedForIdle = false;
      inFlight = true;
      try {
        const usableSession = await params.ensureSession(sessionRef.current);
        if (cancelled || !usableSession || document.visibilityState !== "visible" ||
          resolveAuthPresentationIdentity(usableSession as AuthSessionLike) !== sessionIdentity) return;
        const webVisit = pendingVisit && readMemberPreviewCommunityId() !== communityId;
        pendingVisit = false;
        const summary = await refreshCloudCommunityPresence<SessionT, CommunityPresenceSummary>({
          session: usableSession,
          communityId,
          webVisit,
        }).catch(error => {
          if (webVisit) pendingVisit = true;
          throw error;
        });
        if (!cancelled && activeCommunityIdRef.current === communityId) {
          setActiveCommunityPresenceSummaryState((previous) => reuseEquivalentValue(previous, {
            communityId,
            sessionIdentity,
            summary: summary ?? null,
            status: "resolved",
          }));
        }
      } catch (error) {
        if (!cancelled) {
          console.warn("Failed to refresh community presence:", error);
          setActiveCommunityPresenceSummaryState((previous) => {
            if (
              previous?.communityId !== communityId ||
              previous.sessionIdentity !== sessionIdentity ||
              previous.status === "resolved"
            ) {
              return previous;
            }
            return { communityId, sessionIdentity, summary: null, status: "failed" };
          });
        }
      } finally {
        inFlight = false;
      }
    };
    const markUserActive = (event: Event) => {
      const wasIdle = pausedForIdle || Date.now() - lastInteractionAt > IDLE_PAUSE_MS;
      lastInteractionAt = Date.now();
      if (wasIdle && document.visibilityState === "visible") {
        // Scrolling can be caused by the chat feed moving itself.
        void tick(event.type === "scroll" ? "resume" : "entry");
      }
    };
    const bubbleActivityEvents = ["pointerdown", "keydown", "touchstart", "wheel"] as const;
    for (const eventName of bubbleActivityEvents) {
      window.addEventListener(eventName, markUserActive, { passive: true });
    }
    // `scroll` does not bubble from inner overflow containers (chat feed, courses, tables),
    // so listen in the capture phase so active readers stay marked online.
    // Focus and network refreshes are owned centrally via `resumeEpoch` below.
    window.addEventListener("scroll", markUserActive, { passive: true, capture: true });
    refreshPresenceRef.current = (reason) => {
      lastInteractionAt = Date.now();
      void tick(reason);
    };
    void tick("entry");
    const intervalId = window.setInterval(() => {
      void tick("interval");
    }, COMMUNITY_PRESENCE_HEARTBEAT_INTERVAL_MS);
    return () => {
      cancelled = true;
      refreshPresenceRef.current = () => {};
      window.clearInterval(intervalId);
      for (const eventName of bubbleActivityEvents) {
        window.removeEventListener(eventName, markUserActive);
      }
      window.removeEventListener("scroll", markUserActive, { capture: true });
    };
  }, [params.activeCommunityId, params.communityOpen, params.ensureSession, sessionIdentity]);

  useResumeEpochEffect(params.foregroundEpoch, () => {
    if (params.communityOpen) refreshPresenceRef.current("entry");
  });
  useResumeEpochEffect(params.resumeEpoch, () => {
    refreshPresenceRef.current("resume");
  });

  const scopedCommunityAccessResolution = useMemo(
    () => scopeCommunityAccessResolution(
      communityAccessResolution,
      params.activeCommunityId,
    ),
    [communityAccessResolution, params.activeCommunityId],
  );
  const isAccessSessionIdentityScoped = Boolean(
    sessionIdentity && accessSessionIdentityRef.current === sessionIdentity,
  );
  const realCommunityAccess =
    isAccessSessionIdentityScoped &&
    (scopedCommunityAccessResolution.status === "resolved" ||
    scopedCommunityAccessResolution.status === "refreshing" ||
    scopedCommunityAccessResolution.status === "failed")
      ? scopedCommunityAccessResolution.access
      : null;
  // "View as a member": the rest of the app reads only the lensed access, so
  // every host-or-member choice follows it. It can only take powers away.
  const [memberPreviewCommunityId, setMemberPreviewCommunityId] = useState<string | null>(readMemberPreviewCommunityId);
  const canPreviewMember = canPreviewAsMember(realCommunityAccess);
  const isMemberPreview = canPreviewMember && memberPreviewCommunityId !== null &&
    memberPreviewCommunityId === params.activeCommunityId;
  const activeCommunityAccess = useMemo(
    () => (isMemberPreview && realCommunityAccess ? memberPreviewAccess(realCommunityAccess) : realCommunityAccess),
    [isMemberPreview, realCommunityAccess],
  );
  const setMemberPreview = useCallback((on: boolean) => {
    const communityId = on ? params.activeCommunityId : null;
    writeMemberPreview(communityId, on);
    setMemberPreviewCommunityId(communityId);
  }, [params.activeCommunityId]);
  const memberPreview = useMemo(
    () => ({ available: canPreviewMember, active: isMemberPreview, set: setMemberPreview }),
    [canPreviewMember, isMemberPreview, setMemberPreview],
  );
  const isLoadingCommunityAccess =
    Boolean(sessionIdentity) &&
    (!isAccessSessionIdentityScoped ||
      scopedCommunityAccessResolution.status === "pending");
  const communityAccessLoadError =
    isAccessSessionIdentityScoped && scopedCommunityAccessResolution.status === "failed"
      ? scopedCommunityAccessResolution.error
      : null;
  const retryActiveCommunityAccess = useCallback(() => {
    const currentSession = sessionRef.current;
    if (!currentSession || !params.activeCommunityId) return;
    void reloadActiveCommunityAccess(params.activeCommunityId, currentSession);
  }, [
    params.activeCommunityId,
    reloadActiveCommunityAccess,
  ]);

  // A membership change is independent of the viewer's heartbeat. Keep the
  // presence snapshot for faces and use the live total even while idle.
  const authSubject = resolveAuthSubject(params.session as AuthSessionLike);
  const liveCount = useLiveQuery<number | null>(params.session, "communityDirectory:getCommunityMemberCount",
    authSubject && params.activeCommunityId && activeCommunityAccess?.can_read_chat
      ? { authSubject, communityId: params.activeCommunityId } : null);
  const activeCommunityPresenceSummary = useMemo(() => {
    const communityId = String(params.activeCommunityId ?? "").trim();
    if (!communityId) return null;
    const snapshot = activeCommunityPresenceSummaryState?.communityId === communityId &&
      activeCommunityPresenceSummaryState.sessionIdentity === sessionIdentity
      ? activeCommunityPresenceSummaryState.summary : null;
    if (liveCount.error || liveCount.data == null || liveCount.data === snapshot?.member_count) return snapshot;
    return { ...snapshot, member_count: liveCount.data };
  }, [activeCommunityPresenceSummaryState, params.activeCommunityId, sessionIdentity, liveCount.data, liveCount.error]);
  const isLoadingActiveCommunityPresence = Boolean(
    sessionIdentity &&
    params.activeCommunityId &&
    (
      activeCommunityPresenceSummaryState?.communityId !== params.activeCommunityId ||
      activeCommunityPresenceSummaryState.sessionIdentity !== sessionIdentity ||
      activeCommunityPresenceSummaryState.status === "pending"
    ),
  );

  const communityAccessCapabilities = useMemo(
    () => deriveCommunityAccessCapabilities(activeCommunityAccess),
    [activeCommunityAccess],
  );
  const communityNavVisibility = useMemo(
    () => deriveCommunityNavVisibility(communityAccessCapabilities),
    [communityAccessCapabilities],
  );
  const communityActionGuards = useMemo(
    () => deriveCommunityActionGuards(communityAccessCapabilities),
    [communityAccessCapabilities],
  );

  const isActiveCommunityOwner = communityAccessCapabilities.isOwner;
  const isActiveCommunityAdmin =
    String(activeCommunityAccess?.effective_role ?? "").trim().toLowerCase() === "admin";
  const communitySettingsLayer = deriveCommunitySettingsLayer(activeCommunityAccess);
  const canManageCommunitySettings =
    communitySettingsLayer === "admin" || communitySettingsLayer === "owner";
  const canViewMemberPlanDetailsActiveCommunity = isActiveCommunityOwner || isActiveCommunityAdmin;
  const canViewMembersActiveCommunity = communityNavVisibility.canViewMembers;
  const canViewActiveCommunitySettings = communityNavVisibility.canViewSettings;
  const canViewActiveCommunityPolynet = communityAccessCapabilities.canViewCommunity;
  const canPostMessagesActiveCommunity = communityActionGuards.canPostMessages;
  const canManageResourcesActiveCommunity = communityActionGuards.canManageResources;
  const canModerateContentActiveCommunity = communityActionGuards.canModerateContent;
  const canManageMembersActiveCommunity = communityNavVisibility.canManageMembers;
  const canReviewJoinRequestsActiveCommunity = communityActionGuards.canReviewJoinRequests;
  const canViewActiveCommunityAnalytics = communityNavVisibility.canViewAnalytics;

  const communitySocialSummary = useMemo(() => {
    const onlineFaces = activeCommunityPresenceSummary?.online_faces?.length
      ? activeCommunityPresenceSummary.online_faces
        .filter((face) => Boolean(face?.avatar_url))
        .slice(0, 4)
      : [];
    return {
      memberCount: typeof activeCommunityPresenceSummary?.member_count === "number"
        ? activeCommunityPresenceSummary.member_count
        : null,
      adminCount: typeof activeCommunityPresenceSummary?.admin_count === "number"
        ? activeCommunityPresenceSummary.admin_count
        : null,
      onlineCount: typeof activeCommunityPresenceSummary?.online_count === "number"
        ? activeCommunityPresenceSummary.online_count
        : null,
      onlineFaces,
    };
  }, [
    activeCommunityPresenceSummary?.admin_count,
    activeCommunityPresenceSummary?.member_count,
    activeCommunityPresenceSummary?.online_count,
    activeCommunityPresenceSummary?.online_faces,
  ]);

  return {
    activeCommunityAccess,
    memberPreview,
    isLoadingCommunityAccess,
    communityAccessLoadError,
    retryActiveCommunityAccess,
    activeCommunityPresenceSummary,
    isLoadingActiveCommunityPresence,
    communitySocialSummary,
    reloadActiveCommunityAccess,
    isActiveCommunityOwner,
    communitySettingsLayer,
    canManageCommunitySettings,
    canViewActiveCommunityPolynet,
    canViewMemberPlanDetailsActiveCommunity,
    canViewMembersActiveCommunity,
    canViewActiveCommunitySettings,
    canPostMessagesActiveCommunity,
    canManageResourcesActiveCommunity,
    canModerateContentActiveCommunity,
    canManageMembersActiveCommunity,
    canReviewJoinRequestsActiveCommunity,
    canViewActiveCommunityAnalytics,
  };
}
