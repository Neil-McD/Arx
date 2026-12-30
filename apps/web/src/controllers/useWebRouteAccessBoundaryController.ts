import { useEffect, useMemo, useRef, useState } from "react";
import { resolveAuthPresentationIdentity, type AuthSessionLike } from "../../../../shared/authSession";

import type { AppPage } from "../../../../shared/appShellNavigation";
import {
  APP_ADMISSION_TIMEOUT_MS,
  withAsyncDeadline,
} from "../../../../shared/asyncDeadline";
import { fetchCloudMyCommunityAccessBySlug } from "../../../../shared/cloudCommunityAccessGateway";
import { withCommunityAddress } from "../../../../shared/routeDetails";
import type { PublicRoute } from "../../../../shared/webAppRouteState";
import {
  resolveWebRouteAccessProjection,
  type WebRouteAuthState,
  type WebRouteScopedAccessState,
} from "../../../../shared/webRouteAccess";

type NavigateFn = (
  path: string,
  options?: { replace?: boolean; state?: unknown },
) => void;

type CommunityLike = {
  id: string;
  slug: string;
};

type CommunityAccessLike = {
  community_id: string;
  can_enter_community?: boolean;
  is_owner: boolean;
};

type CommunityResolution = {
  slug: string | null;
  state: WebRouteScopedAccessState;
  verified?: { id: string; subject: string };
};

export function useWebRouteAccessBoundaryController<
  SessionT,
  TCommunity extends CommunityLike,
  TCommunityAccess extends CommunityAccessLike,
>(params: {
  publicRoute: PublicRoute;
  activePage: AppPage;
  activeCommunitySlug: string | null;
  pathname: string;
  authState: WebRouteAuthState;
  session: SessionT | null;
  isAuthBootstrapComplete: boolean;
  communities: TCommunity[];
  accountSetupAccessState: WebRouteScopedAccessState;
  ensureSession: (session?: SessionT | null) => Promise<SessionT | null>;
  loadCommunities: (session: SessionT) => Promise<void>;
  resolveAndEnterMemberDestination: (options?: {
    session?: SessionT | null;
    replace?: boolean;
  }) => Promise<boolean>;
  navigateTo: NavigateFn;
}) {
  const [communityResolution, setCommunityResolution] =
    useState<CommunityResolution>({
      slug: null,
      state: "not_applicable",
    });
  const [communityResolutionError, setCommunityResolutionError] =
    useState<string | null>(null);
  const [communityResolutionAttempt, setCommunityResolutionAttempt] = useState(0);
  const redirectKeyRef = useRef<string | null>(null);

  const slug = String(params.activeCommunitySlug ?? "").trim();
  const matchedCommunity =
    params.publicRoute.kind === "app" && params.activePage === "community"
      ? params.communities.find(
          (community) => String(community.slug ?? "").trim() === slug,
        ) ?? null
      : null;

  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = resolveAuthPresentationIdentity(params.session as AuthSessionLike);

  useEffect(() => {
    const activeSession = sessionRef.current;
    if (
      params.publicRoute.kind !== "app" ||
      params.activePage !== "community" ||
      !slug ||
      !params.isAuthBootstrapComplete ||
      params.authState !== "signed_in" ||
      !sessionIdentity ||
      !activeSession
    ) {
      setCommunityResolution((current) =>
        current.slug === null && current.state === "not_applicable"
          ? current
          : { slug: null, state: "not_applicable" },
      );
      setCommunityResolutionError(null);
      return;
    }

    if (matchedCommunity) {
      setCommunityResolution((current) =>
        current.slug === slug && current.state === "allowed"
          ? current
          : { slug, state: "allowed" },
      );
      setCommunityResolutionError(null);
      return;
    }

    let cancelled = false;
    setCommunityResolution({ slug, state: "resolving" });
    setCommunityResolutionError(null);
    void (async () => {
      try {
        const session = await params.ensureSession(sessionRef.current ?? activeSession);
        if (cancelled) return;
        if (!session) {
          setCommunityResolution({ slug, state: "failed" });
          setCommunityResolutionError(
            "We couldn't open this community. Try again.",
          );
          return;
        }
        const access =
          await fetchCloudMyCommunityAccessBySlug<SessionT, TCommunityAccess>({
            session,
            communitySlug: slug,
          });
        if (cancelled) return;
        if (access && (access.can_enter_community || access.is_owner)) {
          await withAsyncDeadline(params.loadCommunities(session), {
            timeoutMs: APP_ADMISSION_TIMEOUT_MS,
            code: "community_list_hydration_timeout",
          });
          if (cancelled) return;
          // The server resolved a possibly historical address to an ID.
          // Wait for the matching membership before entering the current URL.
          setCommunityResolution({ slug, state: "resolving", verified: { id: access.community_id, subject: sessionIdentity } });
          return;
        }
        setCommunityResolution({ slug, state: "denied" });
      } catch (error) {
        if (cancelled) return;
        console.warn("Failed to resolve joined community route by slug:", error);
        setCommunityResolution({ slug, state: "failed" });
        setCommunityResolutionError(
          "We couldn't open this community. Try again.",
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    matchedCommunity,
    params.activePage,
    params.authState,
    params.ensureSession,
    params.isAuthBootstrapComplete,
    params.loadCommunities,
    params.publicRoute.kind,
    sessionIdentity,
    communityResolutionAttempt,
    slug,
  ]);

  useEffect(() => {
    const { verified } = communityResolution;
    if (!verified || verified.subject !== sessionIdentity || communityResolution.slug !== slug ||
      matchedCommunity || params.activePage !== "community" || params.publicRoute.kind !== "app" ||
      params.authState !== "signed_in") return;
    const current = params.communities.find(row => row.id === verified.id);
    const path = window.location.pathname + window.location.search + window.location.hash;
    const target = current && withCommunityAddress(path, slug, current.slug);
    if (target && target !== path) {
      params.navigateTo(target, { replace: true, state: window.history.state });
      return;
    }
    setCommunityResolution({ slug, state: "failed" });
    setCommunityResolutionError("We couldn't open this community. Try again.");
  }, [communityResolution, matchedCommunity, params.activePage, params.authState, params.communities,
    params.navigateTo, params.publicRoute.kind, sessionIdentity, slug]);

  const communityAccessState = useMemo<WebRouteScopedAccessState>(() => {
    if (
      params.publicRoute.kind !== "app" ||
      params.activePage !== "community" ||
      !slug
    ) {
      return "not_applicable";
    }
    if (params.authState !== "signed_in") return "resolving";
    if (matchedCommunity) return "allowed";
    if (communityResolution.slug !== slug) return "resolving";
    return communityResolution.state;
  }, [
    communityResolution,
    matchedCommunity,
    params.activePage,
    params.authState,
    params.publicRoute.kind,
    slug,
  ]);

  const projection = resolveWebRouteAccessProjection({
    publicRoute: params.publicRoute,
    activePage: params.activePage,
    pathname: params.pathname,
    authState: params.authState,
    communitySlug: slug,
    communityAccessState,
    accountSetupAccessState: params.accountSetupAccessState,
  });

  useEffect(() => {
    if (
      projection.kind !== "redirect_landing" &&
      projection.kind !== "redirect_member_entry" &&
      projection.kind !== "redirect_account_setup" &&
      projection.kind !== "redirect_community_funnel"
    ) {
      redirectKeyRef.current = null;
      return;
    }
    const destination =
      projection.kind === "redirect_community_funnel"
        ? `/c/${encodeURIComponent(projection.communitySlug)}`
        : projection.kind === "redirect_account_setup"
          ? "/onboarding"
        : projection.kind === "redirect_member_entry"
          ? "member-entry"
        : "/";
    const redirectKey = `${sessionIdentity ?? "signed-out"}:${params.pathname}:${destination}`;
    if (redirectKeyRef.current === redirectKey) return;
    redirectKeyRef.current = redirectKey;
    if (projection.kind === "redirect_member_entry") {
      let cancelled = false;
      void params
        .resolveAndEnterMemberDestination({
          session: sessionRef.current,
          replace: true,
        })
        .then((entered) => {
          if (!cancelled && !entered) params.navigateTo("/discover", { replace: true });
        });
      return () => {
        cancelled = true;
      };
    }
    params.navigateTo(destination, { replace: true });
  }, [
    params.navigateTo,
    params.pathname,
    params.resolveAndEnterMemberDestination,
    sessionIdentity,
    projection,
  ]);

  return {
    projection,
    communityResolutionError,
    retryCommunityResolution: () => {
      setCommunityResolutionError(null);
      setCommunityResolutionAttempt((attempt) => attempt + 1);
    },
    shouldHoldRouteForAccess: projection.kind === "hold" ||
      projection.kind === "redirect_landing" ||
      projection.kind === "redirect_member_entry" ||
      projection.kind === "redirect_account_setup" ||
      projection.kind === "redirect_community_funnel",
  };
}
