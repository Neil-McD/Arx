import { useCallback, useEffect, useRef, useState } from "react";
import {
  EMPTY_FOUNDER_BILLING_OVERVIEW,
  loadCloudFounderBillingOverview,
  startCloudFounderBillingPortal,
  startCloudFounderSubscriptionCheckout,
  switchCloudFounderSubscriptionTier,
  type CloudFounderBillingOverview,
} from "../../../../shared/cloudFounderBillingGateway";
import type { FounderPlanTier } from "../../../../shared/founderPlan";
import type { AuthSession } from "../auth";
import { scrubCurrentRouteSearchParams } from "../webAppRuntime";
import { resolveAuthSubject } from "../../../../shared/authSession";
import {
  archiveCloudCommunity,
  restoreCloudCommunityWithoutPayment,
} from "../../../../shared/cloudCommunityAdminGateway";
import { captureProductAnalyticsEvent } from "../posthogAnalytics";

function messageForError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.includes("founder_subscription_payment_settling")) {
    return "Your previous checkout payment is still confirming with Stripe. Refresh in a moment.";
  }
  if (message.includes("founder_subscription_checkout_in_progress")) {
    return "Checkout is already opening for this community. Try again in a moment.";
  }
  if (message.includes("founder_subscription_checkout_already_pending")) {
    return "Checkout is already processing for this community. Refresh in a moment.";
  }
  if (message.includes("founder_subscription_community_already_managed")) {
    return "This community already has a managed subscription.";
  }
  if (message.includes("founder_subscription_tier_unchanged")) {
    return "This community is already on that plan.";
  }
  if (message.includes("founder_subscription_not_active_on_provider")) {
    return "Your subscription needs attention in Stripe before switching plans.";
  }
  if (message.includes("operator_billing_exempt")) {
    return "Operator access is already included for this community.";
  }
  if (message.includes("profile_setup_required")) {
    return "Finish your profile before starting community billing.";
  }
  if (message.includes("founder_guide_stripe_price_id_missing")) {
    return "The $20 Guide plan is not configured in Stripe yet.";
  }
  if (message.includes("founder_stripe_price")) {
    return "This community plan is not configured in Stripe yet.";
  }
  if (message.includes("community_restore_billing_cleanup_incomplete")) {
    return "Archive cleanup must finish before this community can be restored.";
  }
  if (message.includes("community_archive_forbidden")) {
    return "Only the community owner can manage this archive.";
  }
  if (message.includes("community_restore_forbidden")) {
    return "Only the community owner can restore this community.";
  }
  if (message.includes("community_restore_lifecycle_generation_conflict")) {
    return "This community changed while you were restoring it. Refresh and try again.";
  }
  return message.trim() || "Community billing is temporarily unavailable.";
}

export function useWebFounderBillingController(params: {
  session: AuthSession | null;
  ensureSession: (session?: AuthSession | null) => Promise<AuthSession | null>;
  operatorComplimentaryAccess: boolean;
  onCommunityReady?: (
    communityId: string,
    session: AuthSession,
  ) => Promise<void> | void;
}) {
  const [overview, setOverview] = useState<CloudFounderBillingOverview>(
    EMPTY_FOUNDER_BILLING_OVERVIEW,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [overviewAccount, setOverviewAccount] = useState(() => resolveAuthSubject(params.session));
  const [actionCommunityId, setActionCommunityId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const ensureSessionRef = useRef(params.ensureSession);
  ensureSessionRef.current = params.ensureSession;
  const onCommunityReadyRef = useRef(params.onCommunityReady);
  onCommunityReadyRef.current = params.onCommunityReady;
  const refreshGenerationRef = useRef(0);
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const accountId = resolveAuthSubject(params.session);
  const accountRef = useRef(accountId);
  if (accountRef.current !== accountId) {
    accountRef.current = accountId;
    refreshGenerationRef.current += 1;
  }

  const refresh = useCallback(async (
    session?: AuthSession | null,
  ): Promise<CloudFounderBillingOverview | null> => {
    const requestedAccount = accountRef.current;
    if (!requestedAccount || (session && resolveAuthSubject(session) !== requestedAccount)) return null;
    const generation = ++refreshGenerationRef.current;
    const isCurrent = () => accountRef.current === requestedAccount && refreshGenerationRef.current === generation;
    setIsLoading(true);
    try {
      const usableSession = await ensureSessionRef.current(session ?? undefined);
      if (!isCurrent() || resolveAuthSubject(usableSession) !== requestedAccount) return null;
      const next = await loadCloudFounderBillingOverview({ session: usableSession });
      if (!isCurrent()) return null;
      setOverview(next);
      setOverviewAccount(requestedAccount);
      setError(null);
      return next;
    } catch (loadError) {
      if (isCurrent()) setError(messageForError(loadError));
      return null;
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    setOverview(EMPTY_FOUNDER_BILLING_OVERVIEW);
    setOverviewAccount(accountId);
    setError(null);
    const activeSession = sessionRef.current;
    if (!accountId || !activeSession) {
      setIsLoading(false);
      setActionCommunityId(null);
      return;
    }
    void refresh(activeSession);
  }, [accountId, refresh]);

  useEffect(() => () => { refreshGenerationRef.current += 1; }, []);

  useEffect(() => {
    if (!accountId || typeof window === "undefined") return;
    const search = new URLSearchParams(window.location.search);
    const returningCommunityId = String(search.get("founder_community") ?? "").trim();
    if (!returningCommunityId) return;
    let canceled = false;
    let attempt = 0;
    let timeoutId: number | null = null;
    const scheduleNext = () => {
      if (canceled) return;
      timeoutId = window.setTimeout(() => {
        timeoutId = null;
        void poll();
      }, 1_500);
    };
    const poll = async () => {
      if (canceled) return;
      const activeSession = sessionRef.current;
      if (!activeSession || resolveAuthSubject(activeSession) !== accountId) return;
      attempt += 1;
      const next = await refresh(activeSession);
      if (canceled || accountRef.current !== accountId) return;
      if (!next) {
        if (attempt >= 12) {
          scrubCurrentRouteSearchParams(["founder_community", "session_id"]);
          return;
        }
        scheduleNext();
        return;
      }
      const row = next.communities.find(
        (community) => community.community_id === returningCommunityId,
      );
      const isStillPending =
        row?.status === "managed_checkout_pending" ||
        row?.lifecycle_status === "archived";
      if (!isStillPending) {
        if (row?.lifecycle_status === "active") {
          // Only a webhook-confirmed paid subscription counts as activation; an
          // abandoned or expired checkout returns as managed_required.
          if (row.status === "active") {
            captureProductAnalyticsEvent("agent_plan_activated", { community_id: returningCommunityId });
          }
          const latestSession = sessionRef.current ?? activeSession;
          await onCommunityReadyRef.current?.(returningCommunityId, latestSession);
          if (canceled || accountRef.current !== accountId) return;
        }
        scrubCurrentRouteSearchParams(["founder_community", "session_id"]);
        return;
      }
      if (attempt >= 12) {
        scrubCurrentRouteSearchParams(["founder_community", "session_id"]);
        return;
      }
      scheduleNext();
    };
    void poll();
    return () => {
      canceled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [accountId, refresh]);

  const startCheckout = useCallback(async (
    communityId: string,
    planTier?: FounderPlanTier,
  ): Promise<void> => {
    const startedAccount = accountRef.current;
    if (!startedAccount) return;
    const usableSession = await ensureSessionRef.current(sessionRef.current);
    if (!usableSession || accountRef.current !== startedAccount) return;
    if (params.operatorComplimentaryAccess) {
      await refresh(usableSession);
      return;
    }
    setActionCommunityId(communityId);
    setError(null);
    captureProductAnalyticsEvent("agent_plan_checkout_started", {
      community_id: communityId,
      plan_tier: planTier ?? "chief_of_staff",
    });
    try {
      const community = overviewRef.current.communities.find(
        (candidate) => candidate.community_id === communityId,
      );
      const returnPath =
        community &&
        community.lifecycle_status !== "archived" &&
        community.community_slug
          ? `/c/${encodeURIComponent(community.community_slug)}/settings/agent`
          : "/settings/account";
      const returnUrl = `${window.location.origin}${returnPath}?founder_community=${encodeURIComponent(communityId)}`;
      const result = await startCloudFounderSubscriptionCheckout({
        session: usableSession,
        communityId,
        planTier,
        successUrl: returnUrl,
        cancelUrl: returnUrl,
      });
      if (accountRef.current !== startedAccount) return;
      window.location.assign(result.checkout_url);
    } catch (checkoutError) {
      if (accountRef.current !== startedAccount) return;
      setError(messageForError(checkoutError));
      setActionCommunityId(null);
    }
  }, [params.operatorComplimentaryAccess, refresh]);

  const switchTier = useCallback(async (
    communityId: string,
    targetTier: FounderPlanTier,
  ): Promise<boolean> => {
    const startedAccount = accountRef.current;
    if (!startedAccount) return false;
    const usableSession = await ensureSessionRef.current(sessionRef.current);
    if (!usableSession || accountRef.current !== startedAccount) return false;
    if (params.operatorComplimentaryAccess) {
      await refresh(usableSession);
      return false;
    }
    setActionCommunityId(communityId);
    setError(null);
    try {
      await switchCloudFounderSubscriptionTier({
        session: usableSession,
        communityId,
        targetTier,
      });
      if (accountRef.current !== startedAccount) return false;
      await Promise.all([
        refresh(usableSession),
        onCommunityReadyRef.current?.(communityId, usableSession),
      ]);
      return accountRef.current === startedAccount;
    } catch (switchError) {
      if (accountRef.current === startedAccount) {
        setError(messageForError(switchError));
      }
      return false;
    } finally {
      if (accountRef.current === startedAccount) setActionCommunityId(null);
    }
  }, [params.operatorComplimentaryAccess, refresh]);

  const openPortal = useCallback(async (communityId: string): Promise<void> => {
    const startedAccount = accountRef.current;
    if (!startedAccount) return;
    const usableSession = await ensureSessionRef.current(sessionRef.current);
    if (!usableSession || accountRef.current !== startedAccount) return;
    setActionCommunityId(communityId);
    setError(null);
    try {
      const community = overviewRef.current.communities.find(
        (candidate) => candidate.community_id === communityId,
      );
      const returnPath =
        community &&
        community.lifecycle_status !== "archived" &&
        community.community_slug
          ? `/c/${encodeURIComponent(community.community_slug)}/settings/agent`
          : "/settings/account";
      const returnUrl = `${window.location.origin}${returnPath}`;
      const result = await startCloudFounderBillingPortal({
        session: usableSession,
        communityId,
        returnUrl,
      });
      if (accountRef.current !== startedAccount) return;
      window.location.assign(result.portal_url);
    } catch (portalError) {
      if (accountRef.current !== startedAccount) return;
      setError(messageForError(portalError));
      setActionCommunityId(null);
    }
  }, []);

  const watchArchiveCleanup = useCallback(async (communityId: string): Promise<void> => {
    if (typeof window === "undefined") return;
    const startedAccount = accountRef.current;
    if (!startedAccount) return;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 1_500));
      }
      if (accountRef.current !== startedAccount) return;
      const activeSession = sessionRef.current;
      if (!activeSession || resolveAuthSubject(activeSession) !== startedAccount) return;
      const next = await refresh(activeSession);
      if (accountRef.current !== startedAccount) return;
      if (!next) continue;
      const row = next?.communities.find(
        (community) => community.community_id === communityId,
      );
      if (
        !row ||
        row.lifecycle_status !== "archived" ||
        row.archive_billing_cleanup_status !== "pending"
      ) {
        return;
      }
    }
  }, [refresh]);

  const retryArchiveCleanup = useCallback(async (communityId: string): Promise<void> => {
    const startedAccount = accountRef.current;
    if (!startedAccount) return;
    const usableSession = await ensureSessionRef.current(sessionRef.current);
    if (!usableSession || accountRef.current !== startedAccount) return;
    setActionCommunityId(communityId);
    setError(null);
    try {
      await archiveCloudCommunity({ session: usableSession, communityId });
      if (accountRef.current !== startedAccount) return;
      void watchArchiveCleanup(communityId);
    } catch (archiveError) {
      if (accountRef.current === startedAccount) {
        setError(messageForError(archiveError));
      }
    } finally {
      if (accountRef.current === startedAccount) setActionCommunityId(null);
    }
  }, [watchArchiveCleanup]);

  const restoreCommunityWithoutPayment = useCallback(async (
    communityId: string,
    lifecycleGeneration: number,
  ): Promise<void> => {
    const startedAccount = accountRef.current;
    if (!startedAccount) return;
    const usableSession = await ensureSessionRef.current(sessionRef.current);
    if (!usableSession || accountRef.current !== startedAccount) return;
    setActionCommunityId(communityId);
    setError(null);
    try {
      await restoreCloudCommunityWithoutPayment({
        session: usableSession,
        communityId,
        lifecycleGeneration,
      });
      if (accountRef.current !== startedAccount) return;
      await Promise.all([
        refresh(usableSession),
        onCommunityReadyRef.current?.(communityId, usableSession),
      ]);
    } catch (restoreError) {
      if (accountRef.current === startedAccount) {
        setError(messageForError(restoreError));
      }
    } finally {
      if (accountRef.current === startedAccount) setActionCommunityId(null);
    }
  }, [refresh]);

  const visibleOverview = overviewAccount === accountId ? overview : EMPTY_FOUNDER_BILLING_OVERVIEW;
  return {
    overview: visibleOverview,
    isLoading,
    actionCommunityId,
    error,
    fundingAttentionCommunities: visibleOverview.communities.filter(
      (community) =>
        community.lifecycle_status === "active" &&
        community.funding_mode === "managed" &&
        [
          "builder_required",
          "checkout_pending",
          "builder_inactive",
          "builder_past_due",
          "builder_ended",
        ].includes(community.funding_state),
    ),
    refresh,
    startCheckout,
    switchTier,
    openPortal,
    retryArchiveCleanup,
    restoreCommunityWithoutPayment,
    watchArchiveCleanup,
  };
}
