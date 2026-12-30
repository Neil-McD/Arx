import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AuthSession } from "../auth";
import {
  loadCloudAccountSetupStatus,
  prepareCloudProfileAvatarField,
  recordMemberTimezoneRpc,
  resolveCloudOnboardingProfileDetail,
  upsertCloudProfileDetail,
} from "../../../../shared/cloudProfilesGateway";
import {
  formatAccountSetupMissingGuidance,
  getAccountSetupIdentityMissingFields,
  isAccountSetupStatusIdentityComplete,
  type AccountSetupResolution,
  type AccountSetupStatus,
} from "../../../../shared/accountSetup";
import { resolveAuthSubject } from "../../../../shared/authSession";
import type { UserProfileDetail } from "../../../../shared/communityTypes";
import { formatProfileMutationError } from "../../../../shared/profileMutationErrors";
import type { AppPage } from "../../../../shared/appShellNavigation";
import {
  SETUP_RETURN_STORAGE_KEY,
  SETUP_RETURN_TARGET_STORAGE_KEY,
  buildSetupReturnUrl,
  isRootAppRoutePath,
  readSetupReturnCommunity,
  readSetupReturnTargetFromSearch,
  sanitizeOAuthAuthorizeReturnPath,
  type SetupReturnTarget,
} from "../../../../shared/webAppRouteState";
import { useWebProfileSettingsUiController } from "./useWebProfileSettingsUiController";
import { readProfileDraftForUser } from "../../../../shared/profileDraftStorage";
import { readAuthResumeState } from "../../../../shared/authResumeState";
import { captureProductAnalyticsEvent } from "../posthogAnalytics";

type LegalAcceptance = {
  termsOfServiceVersion: string;
  privacyPolicyVersion: string;
} | null;

type ProfileDraft = {
  name: string;
  handle: string;
  bio: string;
};

type OnboardingActions = {
  navigateTo: (path: string, options?: { replace?: boolean }) => void;
  enterDefaultDestination: (options: {
    session: AuthSession;
    replace: boolean;
  }) => Promise<boolean>;
  resumePendingAuthIntent: () => Promise<boolean>;
};

// The community join link (including selected plan/period/app) or Sign in with
// Polynet request someone came from, kept for this tab while they finish setup.
function readStoredSetupReturnTarget(): SetupReturnTarget | null {
  if (typeof window === "undefined") return null;
  const onOnboarding = window.location.pathname.endsWith("/onboarding");
  const fromAddress = onOnboarding ? readSetupReturnTargetFromSearch(window.location.search) : null;
  try {
    if (fromAddress) {
      window.sessionStorage.setItem(SETUP_RETURN_TARGET_STORAGE_KEY, JSON.stringify(fromAddress));
      if (fromAddress.kind === "community") {
        window.sessionStorage.setItem(SETUP_RETURN_STORAGE_KEY, fromAddress.community);
      }
      return fromAddress;
    }
    const rawTarget = window.sessionStorage.getItem(SETUP_RETURN_TARGET_STORAGE_KEY);
    if (rawTarget) {
      const parsed = JSON.parse(rawTarget) as Record<string, unknown>;
      if (parsed?.kind === "oauth") {
        const safePath = sanitizeOAuthAuthorizeReturnPath(String(parsed.path ?? ""));
        if (safePath) return { kind: "oauth", path: safePath };
      } else if (parsed?.kind === "community") {
        const slug = readSetupReturnCommunity(`community=${encodeURIComponent(String(parsed.community ?? ""))}`);
        if (slug) {
          const qs = new URLSearchParams();
          qs.set("community", slug);
          if (parsed.memberOnly === true) qs.set("intent", "member");
          if (typeof parsed.plan === "string") qs.set("plan", parsed.plan);
          if (typeof parsed.period === "string") qs.set("period", parsed.period);
          if (typeof parsed.app === "string") qs.set("app", parsed.app);
          const validated = readSetupReturnTargetFromSearch(`?${qs.toString()}`);
          if (validated) return validated;
        }
      }
    }
    const legacySlug = readSetupReturnCommunity(`community=${window.sessionStorage.getItem(SETUP_RETURN_STORAGE_KEY) ?? ""}`);
    return legacySlug ? { kind: "community", community: legacySlug } : null;
  } catch {
    return fromAddress;
  }
}

function clearStoredSetupReturnTarget(): void {
  try {
    window.sessionStorage.removeItem(SETUP_RETURN_TARGET_STORAGE_KEY);
    window.sessionStorage.removeItem(SETUP_RETURN_STORAGE_KEY);
  } catch { /* nothing kept */ }
}

export function useWebOnboardingProfileController(params: {
  session: AuthSession | null;
  getSession: () => AuthSession | null;
  ensureSession: (
    session?: AuthSession | null,
    reason?: string,
  ) => Promise<AuthSession | null>;
  requireSignIn: (intent?: {
    reason: string;
    payload: Record<string, unknown>;
  }) => void;
  profileStorageUserId: string | null;
  activePage: AppPage;
  publicRouteKind: string;
  shouldHydrateAccountSetup: boolean;
  isAuthBootstrapComplete: boolean;
  resumeEpoch: number;
}) {
  const initialProfileDraft = useMemo<ProfileDraft>(
    () => readProfileDraftForUser(params.profileStorageUserId),
    [params.profileStorageUserId],
  );
  const [cloudProfile, setCloudProfile] = useState<UserProfileDetail | null>(null);
  const [accountSetupStatus, setAccountSetupStatus] =
    useState<AccountSetupStatus | null>(null);
  const [hasLoadedOnboardingProfile, setHasLoadedOnboardingProfile] =
    useState(false);
  const [isOnboardingModalOpen, setIsOnboardingModalOpen] = useState(false);
  const [isSavingOnboarding, setIsSavingOnboarding] = useState(false);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);
  // Keep the community or Sign in with Polynet return target before anything redirects away from ?community=.
  useEffect(() => { readStoredSetupReturnTarget(); }, []);
  const actionsRef = useRef<OnboardingActions>({
    navigateTo: () => undefined,
    enterDefaultDestination: async () => false,
    resumePendingAuthIntent: async () => false,
  });
  const getSessionRef = useRef(params.getSession);
  getSessionRef.current = params.getSession;
  const timezoneSyncKeyRef = useRef<string | null>(null);
  const onboardingRedirectUserIdRef = useRef<string | null>(null);
  const onboardingHydrationUserIdRef = useRef<string | null>(null);
  const accountCompletionContinuationInFlightRef = useRef(false);

  const profile = useWebProfileSettingsUiController({
    profileStorageUserId: params.profileStorageUserId,
    initialProfileDraft,
    session: params.session,
    cloudProfile,
  });

  const effectiveAccountSetupStatus =
    accountSetupStatus ?? cloudProfile?.account_setup ?? null;
  const isAccountSetupResolved =
    !params.session || Boolean(effectiveAccountSetupStatus);
  const isProfileSetupCompleteForPublicActions =
    !params.session ||
    Boolean(
      effectiveAccountSetupStatus &&
      isAccountSetupStatusIdentityComplete(effectiveAccountSetupStatus),
    );
  const isAccountSetupCompleteForBuilderActions =
    !params.session || Boolean(effectiveAccountSetupStatus?.completed);

  const applySavedProfile = useCallback(
    (saved: UserProfileDetail): void => {
      setCloudProfile(saved);
      if (saved.account_setup) {
        setAccountSetupStatus(saved.account_setup);
      }
      setHasLoadedOnboardingProfile(true);
      profile.setProfileName(saved.display_name ?? "");
      profile.setProfileHandle(saved.handle ?? "");
      profile.setProfileBio(saved.bio ?? "");
      profile.setProfileSocialLinks(
        saved.social_links ?? { youtube: "", x: "", instagram: "" },
      );
      profile.setProfileAvatarUrl(saved.avatar_url ?? null);
      profile.setProfileAvatarStorageId(saved.avatar_storage_id ?? null);
      profile.setProfileAvatarFocusX(saved.avatar_focus_x ?? 0.5);
      profile.setProfileAvatarFocusY(saved.avatar_focus_y ?? 0.5);
      profile.setProfileAvatarZoom(saved.avatar_zoom ?? 1);
    },
    [profile],
  );

  const openProfileSetup = useCallback(() => {
    setOnboardingError(null);
    setIsOnboardingModalOpen(true);
  }, []);

  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = resolveAuthSubject(params.session);

  const refreshAccountSetupStatus = useCallback(
    async (
      nextSession: AuthSession | null =
        getSessionRef.current() ?? sessionRef.current,
    ): Promise<AccountSetupResolution> => {
      const startedUserId = resolveAuthSubject(nextSession);
      if (!nextSession || !startedUserId) {
        setAccountSetupStatus(null);
        return { status: "unauthenticated" };
      }
      const usableSession = await params.ensureSession(nextSession);
      if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== startedUserId) {
        return { status: "unauthenticated" };
      }
      if (!usableSession) {
        const error = "We could not verify your account yet. Try again.";
        setOnboardingError(error);
        return { status: "unavailable", error };
      }
      try {
        const status = await loadCloudAccountSetupStatus<AuthSession>({
          session: usableSession,
        });
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== startedUserId) {
          return { status: "unauthenticated" };
        }
        if (!status) {
          const error = "We could not verify your account setup yet. Try again.";
          setOnboardingError(error);
          return { status: "unavailable", error };
        }
        setAccountSetupStatus(status);
        setOnboardingError(null);
        return { status: "resolved", accountSetup: status };
      } catch (cause) {
        const error = formatProfileMutationError(
          cause,
          "We could not verify your account setup yet. Try again.",
        );
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) === startedUserId) {
          setOnboardingError(error);
        }
        return { status: "unavailable", error };
      }
    },
    [params.ensureSession],
  );

  const loadProfileForOnboarding = useCallback(
    async (activeSession: AuthSession): Promise<UserProfileDetail | null> => {
      const userId = resolveAuthSubject(activeSession);
      if (!userId) return null;
      const usableSession = await params.ensureSession(activeSession);
      if (!usableSession || resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== userId) {
        return null;
      }
      try {
        const row = await resolveCloudOnboardingProfileDetail<
          AuthSession,
          UserProfileDetail
        >({
          session: usableSession,
          userId,
        });
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== userId) return null;
        setHasLoadedOnboardingProfile(true);
        if (row?.account_setup) {
          setCloudProfile(row);
          setAccountSetupStatus(row.account_setup);
          setOnboardingError(null);
          profile.applyLoadedProfileToLocal(row);
          return row;
        }
        const error = "We could not verify your account setup yet. Try again.";
        setOnboardingError(error);
        return row;
      } catch (cause) {
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) === userId) {
          setOnboardingError(
            formatProfileMutationError(
              cause,
              "We could not verify your account setup yet. Try again.",
            ),
          );
        }
        throw cause;
      }
    },
    [params.ensureSession, profile],
  );

  const validateProfileInputs = useCallback(
    (legalAcceptance: LegalAcceptance): boolean => {
      const missing = getAccountSetupIdentityMissingFields({
        displayName: profile.profileName,
        handle: profile.profileHandle,
        hasAcceptedPlatformLegal:
          effectiveAccountSetupStatus?.missing.includes("platform_legal") === false ||
          Boolean(legalAcceptance),
      });
      if (missing.includes("display_name") || missing.includes("handle")) {
        setOnboardingError("Add a display name and a valid handle to continue.");
        return false;
      }
      if (missing.includes("platform_legal")) {
        setOnboardingError(
          "Agree to the Terms of Service and acknowledge the Privacy & AI Data Policy to continue.",
        );
        return false;
      }
      return true;
    },
    [effectiveAccountSetupStatus, profile.profileName, profile.profileHandle],
  );

  const completeAccountSetup = useCallback(
    async (legalAcceptance: LegalAcceptance): Promise<boolean> => {
      const activeSession = await params.ensureSession();
      if (!activeSession) {
        params.requireSignIn({ reason: "try_polynet_free", payload: {} });
        return false;
      }
      const userId = resolveAuthSubject(activeSession);
      if (!userId) {
        setOnboardingError(
          "We could not verify your account. Sign in again to continue.",
        );
        return false;
      }
      if (!validateProfileInputs(legalAcceptance)) return false;

      setIsSavingOnboarding(true);
      setOnboardingError(null);
      try {
        const avatarField = await prepareCloudProfileAvatarField<AuthSession>({
          session: activeSession,
          nextValue: profile.profileAvatarUrl,
          currentStorageId: profile.profileAvatarStorageId,
          currentResolvedUrl: profile.profileAvatarUrl,
        });
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== userId) {
          return false;
        }
        const saved = await upsertCloudProfileDetail<
          AuthSession,
          UserProfileDetail
        >({
          session: activeSession,
          userId,
          displayName: profile.profileName.trim(),
          handle: profile.profileHandle.trim() || null,
          avatarStorageId: avatarField.storageId ?? null,
          avatarUrl: avatarField.url ?? null,
          avatarFocusX: profile.profileAvatarFocusX,
          avatarFocusY: profile.profileAvatarFocusY,
          avatarZoom: profile.profileAvatarZoom,
          bio: profile.profileBio.trim() || null,
          socialLinks: profile.profileSocialLinks,
          markOnboardingDismissed: false,
          completeOnboarding: true,
          termsOfServiceVersion:
            legalAcceptance?.termsOfServiceVersion ?? null,
          privacyPolicyVersion:
            legalAcceptance?.privacyPolicyVersion ?? null,
        });
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== userId) {
          return false;
        }
        if (!saved?.account_setup?.completed) {
          setOnboardingError(
            saved?.account_setup
              ? formatAccountSetupMissingGuidance(saved.account_setup)
              : "We could not verify your account setup yet. Try again.",
          );
          return false;
        }
        applySavedProfile(saved);
        setIsOnboardingModalOpen(false);
        return true;
      } catch (error) {
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) === userId) {
          setOnboardingError(
            formatProfileMutationError(error, "Failed to save your profile."),
          );
        }
        return false;
      } finally {
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) === userId) {
          setIsSavingOnboarding(false);
        }
      }
    },
    [
      applySavedProfile,
      params.ensureSession,
      params.requireSignIn,
      profile,
      validateProfileInputs,
    ],
  );

  const continueAfterAccountSetup = useCallback(
    async (): Promise<boolean> => {
      const activeSession = await params.ensureSession();
      if (!activeSession) {
        params.requireSignIn({ reason: "try_polynet_free", payload: {} });
        return false;
      }
      setOnboardingError(null);
      try {
        // A specific invite or app sign-in takes priority over an unrelated
        // request left in browser storage by an earlier sign-in.
        const returnTarget = readStoredSetupReturnTarget();
        if (returnTarget) {
          clearStoredSetupReturnTarget();
          const returnUrl = buildSetupReturnUrl(returnTarget);
          if (returnUrl) {
            window.location.assign(returnUrl);
            return true;
          }
        }
        const pending = readAuthResumeState();
        if (pending && (!pending.subject || pending.subject === resolveAuthSubject(activeSession))) {
          const resumed = await actionsRef.current.resumePendingAuthIntent();
          if (resumed) {
            if (pending.intent.reason === "create_community") {
              actionsRef.current.navigateTo("/discover", { replace: true });
            }
            return true;
          }
          setOnboardingError("We could not continue where you left off. Try again.");
          return false;
        }
        const entered = await actionsRef.current.enterDefaultDestination({
          session: activeSession,
          replace: true,
        });
        if (!entered) {
          setOnboardingError("We could not open your community. Try again.");
          return false;
        }
        return true;
      } catch (error) {
        setOnboardingError(
          formatProfileMutationError(error, "We could not continue after account setup."),
        );
        return false;
      }
    },
    [
      params.ensureSession,
      params.requireSignIn,
    ],
  );

  const completeAccountSetupAndContinue = useCallback(
    async (legalAcceptance: LegalAcceptance): Promise<boolean> => {
      if (accountCompletionContinuationInFlightRef.current) return false;
      accountCompletionContinuationInFlightRef.current = true;
      try {
        if (!(await completeAccountSetup(legalAcceptance))) return false;
        captureProductAnalyticsEvent("account_setup_completed");
        return await continueAfterAccountSetup();
      } finally {
        accountCompletionContinuationInFlightRef.current = false;
      }
    },
    [completeAccountSetup, continueAfterAccountSetup],
  );

  const routeTryPolynetFree = useCallback(
    async (
      nextSession: AuthSession | null =
        getSessionRef.current() ?? sessionRef.current,
    ): Promise<"entered" | "onboarding" | "unavailable" | "unauthenticated"> => {
      const startedUserId = resolveAuthSubject(nextSession);
      if (!nextSession || !startedUserId) {
        params.requireSignIn({ reason: "try_polynet_free", payload: {} });
        return "unauthenticated";
      }
      try {
        const row = await loadProfileForOnboarding(nextSession);
        if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== startedUserId) {
          return "unauthenticated";
        }
        const setup = row?.account_setup ?? null;
        if (!setup) return "unavailable";
        if (setup.completed) {
          setIsOnboardingModalOpen(false);
          // Reloading after the profile write can skip the submit callback.
          // Recover only this person's previously claimed creation request.
          const pending = readAuthResumeState();
          if (pending?.subject === startedUserId && pending.intent.reason === "create_community" &&
            !readStoredSetupReturnTarget() && await actionsRef.current.resumePendingAuthIntent()) {
            actionsRef.current.navigateTo("/discover", { replace: true });
            return "entered";
          }
          const latestSession = getSessionRef.current() ?? sessionRef.current ?? nextSession;
          const entered =
            await actionsRef.current.enterDefaultDestination({
              session: latestSession,
              replace: true,
            });
          if (resolveAuthSubject(getSessionRef.current() ?? sessionRef.current) !== startedUserId) {
            return "unauthenticated";
          }
          if (!entered) {
            setOnboardingError("We could not open your community. Try again.");
            actionsRef.current.navigateTo("/discover", { replace: true });
            return "unavailable";
          }
          return "entered";
        }
        actionsRef.current.navigateTo("/onboarding");
        return "onboarding";
      } catch {
        // A failed lookup is not evidence that account setup is incomplete.
        return "unavailable";
      }
    },
    [
      loadProfileForOnboarding,
      params.requireSignIn,
    ],
  );

  // Once per signed-in person. loadProfileForOnboarding is a new function on
  // most renders, so without this the write ran again on every render until
  // the first answer came back (6 times on a page load).
  const hydratingProfileForRef = useRef<string | null>(null);

  const resetSignedOutState = useCallback(() => {
    setCloudProfile(null);
    setAccountSetupStatus(null);
    setHasLoadedOnboardingProfile(false);
    setIsOnboardingModalOpen(false);
    setIsSavingOnboarding(false);
    setOnboardingError(null);
    timezoneSyncKeyRef.current = null;
    onboardingRedirectUserIdRef.current = null;
    onboardingHydrationUserIdRef.current = null;
    hydratingProfileForRef.current = null;
  }, []);

  useEffect(() => {
    resetSignedOutState();
  }, [params.profileStorageUserId, resetSignedOutState]);

  useEffect(() => {
    const activeSession = sessionRef.current;
    if (
      !params.isAuthBootstrapComplete ||
      !activeSession ||
      !sessionIdentity ||
      params.publicRouteKind !== "app" ||
      params.activePage !== "onboarding" ||
      onboardingHydrationUserIdRef.current === sessionIdentity
    ) {
      return;
    }
    onboardingHydrationUserIdRef.current = sessionIdentity;
    void routeTryPolynetFree(activeSession).then((result) => {
      if (
        result === "unavailable" &&
        onboardingHydrationUserIdRef.current === sessionIdentity
      ) {
        onboardingHydrationUserIdRef.current = null;
      }
    });
  }, [
    params.activePage,
    params.isAuthBootstrapComplete,
    params.publicRouteKind,
    params.resumeEpoch,
    sessionIdentity,
    routeTryPolynetFree,
  ]);

  useEffect(() => {
    const activeSession = sessionRef.current;
    if (
      !params.isAuthBootstrapComplete ||
      !activeSession ||
      !sessionIdentity ||
      params.publicRouteKind !== "app" ||
      params.activePage !== "landing" ||
      !isRootAppRoutePath(window.location.pathname || "/")
    ) {
      return;
    }
    void routeTryPolynetFree(activeSession);
  }, [
    params.activePage,
    params.isAuthBootstrapComplete,
    params.publicRouteKind,
    params.resumeEpoch,
    sessionIdentity,
    routeTryPolynetFree,
  ]);

  useEffect(() => {
    const activeSession = sessionRef.current;
    if (!activeSession || !cloudProfile || !sessionIdentity) return;
    let browserTimezone = "";
    try {
      browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
    } catch {
      return;
    }
    if (!browserTimezone) return;
    const syncKey = `${sessionIdentity}:${browserTimezone}`;
    if (timezoneSyncKeyRef.current === syncKey) return;
    timezoneSyncKeyRef.current = syncKey;
    const stored =
      (cloudProfile as { timezone?: string | null }).timezone ?? null;
    if (stored === browserTimezone) return;
    void recordMemberTimezoneRpc({
      session: activeSession,
      timezone: browserTimezone,
    }).catch(() => null);
  }, [cloudProfile, sessionIdentity]);

  useEffect(() => {
    const activeSession = sessionRef.current;
    if (
      !params.shouldHydrateAccountSetup ||
      !params.isAuthBootstrapComplete ||
      !activeSession ||
      !sessionIdentity ||
      cloudProfile ||
      hasLoadedOnboardingProfile
    ) {
      return;
    }
    if (hydratingProfileForRef.current === sessionIdentity) return;
    hydratingProfileForRef.current = sessionIdentity;
    void loadProfileForOnboarding(activeSession).catch(() => {
      // A failed read may be tried again on the next change.
      if (hydratingProfileForRef.current === sessionIdentity) hydratingProfileForRef.current = null;
    });
  }, [
    cloudProfile,
    hasLoadedOnboardingProfile,
    loadProfileForOnboarding,
    params.isAuthBootstrapComplete,
    sessionIdentity,
    params.shouldHydrateAccountSetup,
  ]);

  return useMemo(
    () => ({
      actionsRef,
      profile,
      cloudProfile,
      setCloudProfile,
      accountSetupStatus,
      setAccountSetupStatus,
      isAccountSetupResolved,
      effectiveAccountSetupStatus,
      isProfileSetupCompleteForPublicActions,
      isAccountSetupCompleteForBuilderActions,
      hasLoadedOnboardingProfile,
      setHasLoadedOnboardingProfile,
      isOnboardingModalOpen,
      setIsOnboardingModalOpen,
      isSavingOnboarding,
      onboardingError,
      setOnboardingError,
      openProfileSetup,
      refreshAccountSetupStatus,
      loadProfileForOnboarding,
      completeAccountSetup,
      completeAccountSetupAndContinue,
      routeTryPolynetFree,
      resetSignedOutState,
    }),
    [
      accountSetupStatus,
      cloudProfile,
      effectiveAccountSetupStatus,
      completeAccountSetup,
      completeAccountSetupAndContinue,
      hasLoadedOnboardingProfile,
      isAccountSetupCompleteForBuilderActions,
      isAccountSetupResolved,
      isOnboardingModalOpen,
      isProfileSetupCompleteForPublicActions,
      isSavingOnboarding,
      loadProfileForOnboarding,
      onboardingError,
      openProfileSetup,
      profile,
      refreshAccountSetupStatus,
      routeTryPolynetFree,
      resetSignedOutState,
    ],
  );
}
