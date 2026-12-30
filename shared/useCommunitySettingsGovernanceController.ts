import { isMembershipPrice, MEMBERSHIP_PRICE_HELP, usdPriceCents } from "./communityPricing";
import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import { resolveUsableSession, type EnsureSessionFn } from "./ensureUsableSession";
import { toCanonicalCommunityVisibility } from "./communityVisibility";
import { getCommunityPublishReadinessBlockingFields } from "./communityPublishReadiness";

import {
  leaveCloudCommunity,
  prepareCloudCommunityBrandingField,
  saveCloudCommunityMemberSettings,
  saveCloudCommunitySettings,
  type CloudCommunitySettingsSaveResult,
} from "./cloudCommunityAdminGateway";

type CommunitySettingsBaseline = {
  pendingMonthlyCents?: number | null;
  communityId: string;
  settingsRevision: number;
  slug: string;
  pricing: { monthly: string; annual: string };
  name: string;
  oneLiner: string;
  visibility: string;
  avatarUrl: string | null;
  avatarStorageId: string | null;
  bannerUrl: string | null;
  bannerStorageId: string | null;
};

type SessionLike = {
  user: {
    id: string;
  };
};

type UseCommunitySettingsGovernanceControllerArgs<SessionT extends SessionLike> = {
  activeCommunityId: string | null;
  session: SessionT | null;
  ensureSession?: EnsureSessionFn<SessionT>;
  // Asks before something that can't be undone; `yes` is the word on the button.
  confirmAction: (message: string, yes: string) => boolean | Promise<boolean>;
  loadCommunities: (session: SessionT) => Promise<void>;
  onLeaveCommunityLocalState: (leavingCommunityId: string) => void;

  setCommunityMemberSettingsError: Dispatch<SetStateAction<string | null>>;
  setIsLoadingCommunityMemberSettings: Dispatch<SetStateAction<boolean>>;
  setCommunityMemberMuted: Dispatch<SetStateAction<boolean>>;
  setIsLeavingCommunity: Dispatch<SetStateAction<boolean>>;

  communitySettingsName: string;
  communitySettingsOneLiner: string;
  communitySettingsAbout: string;
  communitySettingsVisibility: string;
  communitySettingsAvatarUrl: string | null;
  communitySettingsAvatarFocusX: number;
  communitySettingsAvatarFocusY: number;
  communitySettingsAvatarZoom: number;
  communitySettingsBannerUrl: string | null;
  communitySettingsBannerFocusX: number;
  communitySettingsBannerFocusY: number;
  communitySettingsBannerZoom: number;
  communitySettingsPricingMode: string;
  communitySettingsPriceUsdMonthly: string;
  communitySettingsPriceUsdAnnual: string;
  isValidCommunitySlug: (slug: string) => boolean;
  setCommunitySettingsError: Dispatch<SetStateAction<string | null>>;
  setIsSavingCommunitySettings: Dispatch<SetStateAction<boolean>>;
  getCommunitySettingsDraftRevision: () => number;
  getCommunitySettingsBaseline: () => CommunitySettingsBaseline | null;
  onCommunitySettingsConflict: () => void;
  onSaveCommunitySettingsSuccess: (
    result: CloudCommunitySettingsSaveResult,
    context: {
      savedDraftRevision: number;
    },
  ) => void;
};

function parsePriceBaseUnits(raw: string, saved: string): number | null {
  if (!raw.trim()) return null;
  const cents = usdPriceCents(raw);
  // A legacy amount can stay in place during unrelated profile edits.
  if (cents === null || (raw !== saved && !isMembershipPrice(cents))) throw new Error(MEMBERSHIP_PRICE_HELP);
  return cents;
}

function formatCommunitySettingsErrorMessage(error: unknown): string {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "Failed to save settings.";
  if (
    message === "community_monetization_owner_required" ||
    message === "community_owner_required"
  ) {
    return "Only the community owner can change identity, branding, publishing, or deletion settings.";
  }
  if (message === "community_payout_access_required") {
    return "Community monetization is not available for this account yet.";
  }
  if (message === "community_stripe_connect_required") {
    return "Connect Stripe before enabling paid access for this community.";
  }
  if (message === "community_stripe_connect_not_ready") {
    return "Finish Stripe onboarding before enabling paid access for this community.";
  }
  if (message.includes("community_publish_ready_required")) {
    return "Published communities need a name, one-liner, avatar, and banner.";
  }
  if (message.includes("community_price_invalid")) return MEMBERSHIP_PRICE_HELP;
  if (message.includes("community_slug_taken")) {
    return "That address is taken. Pick another.";
  }
  if (message.includes("community_slug_invalid")) {
    return "Pick a different address: 3-32 letters, numbers and dashes, and not a reserved word like admin or www.";
  }
  if (message.includes("community_slug_locked_by_site")) {
    return "This community's site is published at its current address, so the address can't change yet.";
  }
  if (message.includes("community_settings_conflict")) {
    return "Settings changed elsewhere. Reload the latest settings to continue.";
  }
  return message;
}

export function useCommunitySettingsGovernanceController<SessionT extends SessionLike>(
  args: UseCommunitySettingsGovernanceControllerArgs<SessionT>,
) {
  const argsRef = useRef(args);
  argsRef.current = args;
  const communitySettingsSaveInFlightRef = useRef(false);

  const handleToggleCommunityMute = useCallback(async (nextMuted: boolean) => {
    const current = argsRef.current;
    const session = await resolveUsableSession(current.session, current.ensureSession);
    const communityId = current.activeCommunityId;
    if (!session || !communityId) return;
    current.setCommunityMemberSettingsError(null);
    current.setIsLoadingCommunityMemberSettings(true);
    try {
      await saveCloudCommunityMemberSettings({
        session,
        communityId,
        muted: nextMuted,
        mutedUntil: null,
      });
      current.setCommunityMemberMuted(nextMuted);
    } catch (error) {
      const message =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : "Failed to update settings.";
      current.setCommunityMemberSettingsError(message);
    } finally {
      current.setIsLoadingCommunityMemberSettings(false);
    }
  }, []);

  const handleLeaveCommunity = useCallback(async () => {
    const current = argsRef.current;
    const session = await resolveUsableSession(current.session, current.ensureSession);
    const communityId = current.activeCommunityId;
    if (!session || !communityId) return;

    const confirmed = await current.confirmAction("Leave this community? Access ends immediately. If you pay through another service, cancel there separately.", "Leave");
    if (!confirmed) return;
    current.setCommunityMemberSettingsError(null);
    current.setIsLeavingCommunity(true);
    try {
      const result = await leaveCloudCommunity({
        session,
        communityId,
        expectedBilling: null,
      });
      if ("access_until" in result) return;
      current.onLeaveCommunityLocalState(communityId);
      await current.loadCommunities(session);
    } catch (error) {
      const message =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : "Failed to leave community.";
      current.setCommunityMemberSettingsError(message.includes("member_billing_changed")
        ? "Your membership changed. Check Billing before leaving." : "Couldn't leave the community. Try again.");
    } finally {
      current.setIsLeavingCommunity(false);
    }
  }, []);

  const handleSaveCommunitySettings = useCallback(async (launchChoice?: "paid" | "free", newSlug?: string) => {
    if (communitySettingsSaveInFlightRef.current) return;
    communitySettingsSaveInFlightRef.current = true;
    const current = argsRef.current;
    const savedDraftRevision = current.getCommunitySettingsDraftRevision();
    const baseline = current.getCommunitySettingsBaseline();
    let session: SessionT | null;
    try {
      session = await resolveUsableSession(current.session, current.ensureSession);
    } catch (error) {
      current.setCommunitySettingsError(
        formatCommunitySettingsErrorMessage(error),
      );
      communitySettingsSaveInFlightRef.current = false;
      return;
    }
    const communityId = current.activeCommunityId;
    if (!session || !communityId) {
      communitySettingsSaveInFlightRef.current = false;
      return;
    }
    if (
      !baseline ||
      baseline.communityId !== communityId ||
      !Number.isSafeInteger(baseline.settingsRevision)
    ) {
      current.setCommunitySettingsError(
        "Load the latest community settings before saving.",
      );
      communitySettingsSaveInFlightRef.current = false;
      return;
    }

    current.setCommunitySettingsError(null);
    current.setIsSavingCommunitySettings(true);
    const name = current.communitySettingsName.trim();
    const slug = newSlug ?? baseline.slug;
    if (!name || !slug) {
      current.setCommunitySettingsError("Name and slug are required.");
      current.setIsSavingCommunitySettings(false);
      communitySettingsSaveInFlightRef.current = false;
      return;
    }
    if (newSlug !== undefined && !current.isValidCommunitySlug(slug)) {
      current.setCommunitySettingsError("Slug must be 3–32 characters (letters, numbers, hyphens).");
      current.setIsSavingCommunitySettings(false);
      communitySettingsSaveInFlightRef.current = false;
      return;
    }

    const rawVisibility = String(current.communitySettingsVisibility ?? "")
      .trim()
      .toLowerCase();
    if (rawVisibility && !["published", "unlisted", "public", "private"].includes(rawVisibility)) {
      current.setCommunitySettingsError("Visibility must be published or unlisted.");
      current.setIsSavingCommunitySettings(false);
      communitySettingsSaveInFlightRef.current = false;
      return;
    }
    const visibility = toCanonicalCommunityVisibility(rawVisibility || "unlisted", "unlisted");
    const blockingPublishFields = getCommunityPublishReadinessBlockingFields({
      currentVisibility: baseline.visibility,
      nextVisibility: visibility,
      current: {
        name: baseline.name,
        oneLiner: baseline.oneLiner,
        avatarUrl: baseline.avatarUrl,
        avatarStorageId: baseline.avatarStorageId,
        bannerUrl: baseline.bannerUrl,
        bannerStorageId: baseline.bannerStorageId,
      },
      next: {
        name,
        oneLiner: current.communitySettingsOneLiner,
        avatarUrl: current.communitySettingsAvatarUrl,
        bannerUrl: current.communitySettingsBannerUrl,
      },
    });
    if (blockingPublishFields.length > 0) {
      current.setCommunitySettingsError(
        "Published communities need a name, one-liner, avatar, and banner.",
      );
      current.setIsSavingCommunitySettings(false);
      communitySettingsSaveInFlightRef.current = false;
      return;
    }

    try {
      const monthlyEnabled = current.communitySettingsPricingMode === "monthly";
      const annualEnabled = current.communitySettingsPricingMode === "annual";
      if (launchChoice && !baseline.pendingMonthlyCents) throw new Error("Reload your saved offer before continuing.");
      const monthlyAmount = launchChoice === "paid" ? baseline.pendingMonthlyCents! : monthlyEnabled ? parsePriceBaseUnits(current.communitySettingsPriceUsdMonthly, baseline.pricing.monthly) : null;
      const annualAmount = annualEnabled ? parsePriceBaseUnits(current.communitySettingsPriceUsdAnnual, baseline.pricing.annual) : null;
      if (monthlyEnabled && monthlyAmount == null) throw new Error("Enter a monthly price.");
      if (annualEnabled && annualAmount == null) throw new Error("Enter an annual price.");
      const [avatarField, bannerField] = await Promise.all([
        prepareCloudCommunityBrandingField({
          session,
          kind: "avatar",
          nextValue: current.communitySettingsAvatarUrl,
          currentStorageId: baseline.avatarStorageId,
          currentResolvedUrl: baseline.avatarUrl,
        }),
        prepareCloudCommunityBrandingField({
          session,
          kind: "banner",
          nextValue: current.communitySettingsBannerUrl,
          currentStorageId: baseline.bannerStorageId,
          currentResolvedUrl: baseline.bannerUrl,
        }),
      ]);

      const result = await saveCloudCommunitySettings({
        session,
        communityId,
        expectedSettingsRevision: baseline.settingsRevision,
        switchLaunchToFree: launchChoice === "free" || undefined,
        name,
        slug,
        oneLiner: current.communitySettingsOneLiner.trim() || null,
        about: current.communitySettingsAbout.trim() || null,
        avatarStorageId: avatarField.storageId ?? null,
        avatarUrl: avatarField.url ?? null,
        avatarFocusX: current.communitySettingsAvatarFocusX,
        avatarFocusY: current.communitySettingsAvatarFocusY,
        avatarZoom: current.communitySettingsAvatarZoom,
        bannerStorageId: bannerField.storageId ?? null,
        bannerUrl: bannerField.url ?? null,
        bannerFocusX: current.communitySettingsBannerFocusX,
        bannerFocusY: current.communitySettingsBannerFocusY,
        bannerZoom: current.communitySettingsBannerZoom,
        visibility,
        monthlyAmountBaseUnits: monthlyAmount,
        annualAmountBaseUnits: annualAmount,
      });
      if (!result?.community_id) throw new Error("Failed to save settings.");
      current.onSaveCommunitySettingsSuccess(
        {
          ...result,
          visibility: toCanonicalCommunityVisibility(result.visibility, "unlisted"),
        },
        {
          savedDraftRevision,
        },
      );
    } catch (error) {
      if (String(error ?? "").includes("community_settings_conflict")) {
        current.onCommunitySettingsConflict();
      }
      current.setCommunitySettingsError(formatCommunitySettingsErrorMessage(error));
    } finally {
      current.setIsSavingCommunitySettings(false);
      communitySettingsSaveInFlightRef.current = false;
    }
  }, []);

  return {
    handleToggleCommunityMute,
    handleLeaveCommunity,
    handleSaveCommunitySettings,
  };
}
