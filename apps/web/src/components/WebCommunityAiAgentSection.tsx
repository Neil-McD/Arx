import { useState, type ReactNode } from "react";
import { clearPlanOffer, readPlanOffer } from "../../../../shared/landingPlanChoice";
import {
  WebCommunityAiAgentInstructionsEditor,
  type WebCommunityAiAgentInstructionsEditorProps,
} from "./WebCommunityAiAgentInstructionsEditor";
import { WebCommunityHandbookEditor, type WebCommunityHandbookEditorProps } from "./WebCommunityHandbookEditor";
import { WebCommunityAiRulesEditor } from "./WebCommunityAiRulesEditor";
import { CommunityFounderBriefSection } from "./CommunityFounderBriefSection";
import {
  CommunityCreditsRows,
  CommunityProactiveCoachRows,
  useCommunityMemberCoachSettings,
} from "./CommunityMemberCoachSettingsSection";
import type { CloudFounderBillingCommunity } from "../../../../shared/cloudFounderBillingGateway";
import {
  POLYNET_FOUNDER_CHIEF_OF_STAFF_MONTHLY_PRICE_BASE_UNITS,
  POLYNET_FOUNDER_GUIDE_MONTHLY_PRICE_BASE_UNITS,
  POLYNET_FOUNDER_PLAN_MONTHLY_PRICE_BASE_UNITS,
  type FounderPlanTier,
} from "../../../../shared/founderPlan";
import {
  builderFundingActionLabel,
  builderFundingStateLabel,
  formatBuilderOfferPrice,
  founderPlanTierDisplayName,
  resolveBuilderOfferPrimaryAction,
} from "../../../../shared/builderOffer";
import { SettingsButton, SettingsGroup, SettingsRow } from "./SettingsRows";

// This community's Agent plan lives on its Guide settings pane.
export type WebCommunityAgentPlanProps = {
  community: CloudFounderBillingCommunity | null;
  guideTierAvailable?: boolean;
  guideMonthlyPriceBaseUnits?: number;
  chiefOfStaffMonthlyPriceBaseUnits?: number;
  isLoading: boolean;
  isActing: boolean;
  error: string | null;
  startCheckout?: (communityId: string, planTier?: FounderPlanTier) => Promise<void> | void;
  switchTier?: (communityId: string, targetTier: FounderPlanTier) => Promise<boolean> | void;
  openPortal: (communityId: string) => Promise<void> | void;
  refresh: () => Promise<unknown> | void;
};

// The plan the host picked on the public pricing section, offered first until
// they start it or say not now (shared/landingPlanChoice.ts).
function ChosenPlanOffer(props: {
  communityId: string;
  guideTierAvailable: boolean;
  guidePriceLabel: string;
  chiefOfStaffPriceLabel: string;
  isActing: boolean;
  onStart: (tier: FounderPlanTier) => void;
}) {
  const [offer, setOffer] = useState<FounderPlanTier | null>(() => readPlanOffer(props.communityId));
  if (!offer || (offer === "guide" && !props.guideTierAvailable)) return null;
  const name = offer === "guide" ? "Guide" : "Chief of Staff";
  const price = offer === "guide" ? props.guidePriceLabel : props.chiefOfStaffPriceLabel;
  return (
    <SettingsRow
      label={`You picked ${name}`}
      help={offer === "guide"
        ? "Switch on Guide: 24/7 answers, Community Brain memory, and built-in video calls with automatic replays in Knowledge."
        : "Switch on Chief of Staff: Call Intelligence, daily morning briefs, member check-ins and reply drafts, on top of Guide."}
    >
      <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
        <SettingsButton variant="primary" disabled={props.isActing} onClick={() => props.onStart(offer)}>
          {props.isActing ? "Opening…" : `Start ${name} — ${price}`}
        </SettingsButton>
        <SettingsButton variant="secondary" onClick={() => { clearPlanOffer(props.communityId); setOffer(null); }}>Not now</SettingsButton>
      </span>
    </SettingsRow>
  );
}

function renderAgentPlanRows(plan: WebCommunityAgentPlanProps): ReactNode | null {
  const community = plan.community;
  if (!community) {
    // Couldn't load: say so and offer a retry, rather than dropping the group.
    if (plan.error && !plan.isLoading) {
      return (
        <SettingsRow label="Community plan" help={<span className="settings-v1-error">{plan.error}</span>}>
          <SettingsButton onClick={() => void plan.refresh()}>Retry</SettingsButton>
        </SettingsRow>
      );
    }
    return plan.isLoading ? <SettingsRow label="Community plan" help="Loading…" /> : null;
  }

  const action = resolveBuilderOfferPrimaryAction({
    state: community.funding_state,
    allowedActions: community.allowed_actions,
  });
  const comped = community.funding_mode === "operator_comp";
  const guidePriceUnits =
    plan.guideMonthlyPriceBaseUnits ?? POLYNET_FOUNDER_GUIDE_MONTHLY_PRICE_BASE_UNITS;
  const chiefOfStaffPriceUnits =
    plan.chiefOfStaffMonthlyPriceBaseUnits ??
    POLYNET_FOUNDER_CHIEF_OF_STAFF_MONTHLY_PRICE_BASE_UNITS;
  const guidePriceLabel = formatBuilderOfferPrice(guidePriceUnits);
  const chiefOfStaffPriceLabel = formatBuilderOfferPrice(chiefOfStaffPriceUnits);
  const guideTierAvailable = plan.guideTierAvailable === true;

  if (comped) {
    return (
      <SettingsRow
        label="Chief of Staff"
        help="Included by Polynet (20,000 AI credits/month & full proactive suite). The community itself is free."
      >
        <span className="settings-v1-value">Included</span>
      </SettingsRow>
    );
  }

  const hasGrantingSubscription =
    community.funding_state === "builder_active" ||
    community.funding_state === "builder_canceling";
  const currentTier: FounderPlanTier | null = community.plan_tier ?? null;
  const isGrandfatheredLegacy =
    currentTier === "chief_of_staff" &&
    community.monthly_price_base_units === POLYNET_FOUNDER_PLAN_MONTHLY_PRICE_BASE_UNITS;

  // Active paid subscription (Guide or Chief of Staff): show current tier, billing portal, and in-place tier switch.
  if (hasGrantingSubscription && currentTier) {
    const periodNote =
      community.funding_state === "builder_canceling" && community.current_period_end_at
        ? `Ends ${new Date(community.current_period_end_at).toLocaleDateString()}.`
        : "Active.";
    const currentPriceLabel = formatBuilderOfferPrice(community.monthly_price_base_units);
    const currentSummary =
      currentTier === "guide"
        ? `${periodNote} ${currentPriceLabel} · 3,000 AI credits and 5,000 call min/month · 24/7 member guide, Community Brain, and built-in calls with automatic replays.`
        : `${periodNote} ${currentPriceLabel}${isGrandfatheredLegacy ? " (grandfathered)" : ""} · 20,000 AI credits and 25,000 call min/month · Call Intelligence, daily briefs, proactive check-ins, auto-replies and optional $30 boosts.`;

    return (
      <>
        <SettingsRow
          label={founderPlanTierDisplayName(currentTier)}
          help={
            plan.error ? (
              <span className="settings-v1-error">{plan.error}</span>
            ) : (
              currentSummary
            )
          }
        >
          <SettingsButton
            variant="secondary"
            disabled={plan.isActing}
            onClick={() => void plan.openPortal(community.community_id)}
          >
            {plan.isActing ? "Opening…" : "Manage billing"}
          </SettingsButton>
        </SettingsRow>
        {currentTier === "guide" && plan.switchTier ? (
          <SettingsRow
            label={`Upgrade to Chief of Staff — ${chiefOfStaffPriceLabel}`}
            help="Unlocks Call Intelligence (100-person calls with auto-transcripts, recaps, decisions and brain memory), daily morning briefs, proactive member check-ins, auto-replies, optional $30 boosts, and 20,000 AI credits + 25,000 call min/month. Prorated immediately on your card on file."
          >
            <SettingsButton
              variant="primary"
              disabled={plan.isActing}
              onClick={() => void plan.switchTier?.(community.community_id, "chief_of_staff")}
            >
              {plan.isActing ? "Upgrading…" : "Upgrade to Chief of Staff"}
            </SettingsButton>
          </SettingsRow>
        ) : null}
        {currentTier === "chief_of_staff" && guideTierAvailable && plan.switchTier ? (
          <SettingsRow
            label={`Switch to Guide — ${guidePriceLabel}`}
            help={
              isGrandfatheredLegacy
                ? "Switches to Guide (3,000 AI credits, 5,000 call min/month, 25-person calls with replays) and pauses Call Intelligence, proactive check-ins, Daily Briefs and boosts. Leaving your grandfathered $79 rate moves you to current pricing if you upgrade again later."
                : "Switches to Guide (3,000 AI credits, 5,000 call min/month, 25-person calls with replays) and pauses Call Intelligence, proactive check-ins, Daily Briefs and boosts."
            }
          >
            <SettingsButton
              variant="secondary"
              disabled={plan.isActing}
              onClick={() => void plan.switchTier?.(community.community_id, "guide")}
            >
              {plan.isActing ? "Switching…" : "Switch to Guide"}
            </SettingsButton>
          </SettingsRow>
        ) : null}
      </>
    );
  }

  // Past due or inactive subscription: direct to Stripe Billing Portal to fix payment.
  if (action === "manage_builder") {
    return (
      <SettingsRow
        label={currentTier ? founderPlanTierDisplayName(currentTier) : "Community plan"}
        help={
          plan.error ? (
            <span className="settings-v1-error">{plan.error}</span>
          ) : (
            `${builderFundingStateLabel(community.funding_state)}. ${formatBuilderOfferPrice(community.monthly_price_base_units)}; the community itself stays free.`
          )
        }
      >
        <SettingsButton
          variant="primary"
          disabled={plan.isActing}
          onClick={() => void plan.openPortal(community.community_id)}
        >
          {plan.isActing
            ? "Opening…"
            : builderFundingActionLabel({
                action,
                state: community.funding_state,
                includePrice: false,
              })}
        </SettingsButton>
      </SettingsRow>
    );
  }

  // Free community (or incomplete checkout): show the 3-tier ladder cleanly.
  const pendingTier = community.checkout_pending ? community.pending_checkout_plan_tier ?? null : null;
  const startPlan = (tier: FounderPlanTier) => {
    clearPlanOffer(community.community_id);
    if (plan.startCheckout) void plan.startCheckout(community.community_id, tier);
  };

  return (
    <>
      <ChosenPlanOffer
        communityId={community.community_id}
        guideTierAvailable={guideTierAvailable}
        guidePriceLabel={guidePriceLabel}
        chiefOfStaffPriceLabel={chiefOfStaffPriceLabel}
        isActing={plan.isActing}
        onStart={startPlan}
      />
      <SettingsRow
        label="Free — $0/month"
        help={
          plan.error ? (
            <span className="settings-v1-error">{plan.error}</span>
          ) : (
            "Current plan. Unlimited members, channels, messages, courses, events and pods, weekly digest emails, and your own Claude or ChatGPT."
          )
        }
      >
        <span className="settings-v1-value">Current</span>
      </SettingsRow>
      {guideTierAvailable ? (
        <SettingsRow
          label={`Guide — ${guidePriceLabel}`}
          help="Built-in Zoom plus a 24/7 support rep who knows your whole community. Private guide, @mentions, Community Brain, and built-in calls with automatic replays in Knowledge (3,000 AI credits and 5,000 call min/month)."
        >
          <SettingsButton
            variant="secondary"
            disabled={plan.isActing}
            onClick={() => startPlan("guide")}
          >
            {plan.isActing
              ? "Opening…"
              : pendingTier === "guide"
                ? "Resume Guide checkout"
                : `Start Guide — ${guidePriceLabel}`}
          </SettingsButton>
        </SettingsRow>
      ) : null}
      <SettingsRow
        label={`Chief of Staff — ${chiefOfStaffPriceLabel}`}
        help="Works like a client success manager, support team and call stack in one. Everything in Guide plus Call Intelligence (100-person calls turned into recaps, decisions and brain memory), daily morning briefs, proactive check-ins, auto-replies, and optional $30 boosts (20,000 AI credits and 25,000 call min/month)."
      >
        <SettingsButton
          variant="primary"
          disabled={plan.isActing}
          onClick={() => startPlan("chief_of_staff")}
        >
          {plan.isActing
            ? "Opening…"
            : pendingTier === "chief_of_staff"
              ? "Resume checkout"
              : `Start Chief of Staff — ${chiefOfStaffPriceLabel}`}
        </SettingsButton>
      </SettingsRow>
    </>
  );
}

type WebCommunityAiAgentSectionProps = {
  activeCommunity: unknown | null;
  hasSession: boolean;
  canManageMembersActiveCommunity: boolean;
  isLoadingCommunityAgentConfig: boolean;
  communityAgentConfigError: string | null;
  onRequireSignIn: () => void;
  instructionsEditorProps: WebCommunityAiAgentInstructionsEditorProps;
  handbookEditorProps?: WebCommunityHandbookEditorProps<any>;
  agentPlan?: WebCommunityAgentPlanProps;
  communityId?: string | null;
  isOwner?: boolean;
  session?: unknown;
  ensureSession?: (session: any) => Promise<any | null>;
  soulMemoryRows?: ReactNode;
  embedded?: boolean;
};

const NOOP_ENSURE_SESSION = async () => null;

export function WebCommunityAiAgentSection(props: WebCommunityAiAgentSectionProps) {
  const {
    activeCommunity,
    hasSession,
    canManageMembersActiveCommunity,
    isLoadingCommunityAgentConfig,
    communityAgentConfigError,
    onRequireSignIn,
    instructionsEditorProps,
    handbookEditorProps,
  } = props;

  const planCommunity = props.agentPlan?.community ?? null;
  const isComped = planCommunity?.funding_mode === "operator_comp";
  const hasGrantingSubscription =
    planCommunity?.funding_state === "builder_active" ||
    planCommunity?.funding_state === "builder_canceling";
  const isFundedCommunity = Boolean(isComped || hasGrantingSubscription);
  const effectivePlanTier: FounderPlanTier | null = isComped
    ? "chief_of_staff"
    : hasGrantingSubscription
      ? planCommunity?.plan_tier ?? null
      : null;
  const isChiefOfStaffFunded = Boolean(
    isFundedCommunity && effectivePlanTier === "chief_of_staff",
  );

  const coach = useCommunityMemberCoachSettings({
    communityId: props.communityId ?? null,
    session: props.session ?? null,
    ensureSession: props.ensureSession ?? NOOP_ENSURE_SESSION,
    planTier: effectivePlanTier,
    enabled: Boolean(props.isOwner && props.communityId && props.ensureSession && isFundedCommunity),
  });

  const ready =
    activeCommunity &&
    hasSession &&
    canManageMembersActiveCommunity &&
    !isLoadingCommunityAgentConfig &&
    !communityAgentConfigError;

  const planRows = props.agentPlan ? renderAgentPlanRows(props.agentPlan) : null;
  const showCreditsRows = Boolean(props.isOwner && isFundedCommunity);
  const hasCreditsContent = Boolean(
    showCreditsRows &&
      ((coach.impact && coach.spendSummary) || (coach.error && coach.isGuideTier)),
  );
  const showPlanAndCreditsGroup = planRows !== null || hasCreditsContent;
  const showProactiveGroup = Boolean(
    props.isOwner &&
      props.communityId &&
      props.ensureSession &&
      isChiefOfStaffFunded,
  );

  return (
    <>
      {showPlanAndCreditsGroup ? (
        <SettingsGroup label="Plan & credits">
          {planRows}
          {showCreditsRows ? <CommunityCreditsRows coach={coach} /> : null}
        </SettingsGroup>
      ) : null}

      <SettingsGroup label="Voice & knowledge">
        {ready ? (
          <>
            <WebCommunityAiAgentInstructionsEditor
              key={`instructions:${props.communityId ?? "none"}`}
              {...instructionsEditorProps}
              bare
            />
            {handbookEditorProps ? (
              <WebCommunityHandbookEditor
                key={`handbook:${props.communityId ?? "none"}`}
                {...handbookEditorProps}
                bare
              />
            ) : null}
            {props.soulMemoryRows ?? null}
          </>
        ) : (
          <SettingsRow
            label="The guide"
            help={
              !activeCommunity
                ? "Pick a community first."
                : !hasSession
                  ? "Sign in to set up the guide."
                  : !canManageMembersActiveCommunity
                    ? "Only owners and admins set up the guide."
                    : isLoadingCommunityAgentConfig
                      ? "Loading…"
                      : <span className="settings-v1-error">{communityAgentConfigError}</span>
            }
          >
            {!hasSession && activeCommunity ? (
              <SettingsButton onClick={onRequireSignIn}>Sign in</SettingsButton>
            ) : null}
          </SettingsRow>
        )}
      </SettingsGroup>

      {showProactiveGroup && props.communityId && props.ensureSession ? (
        <SettingsGroup label="Proactive work">
          <CommunityFounderBriefSection
            bare
            communityId={props.communityId}
            session={props.session ?? null}
            ensureSession={props.ensureSession}
            planTier={effectivePlanTier}
          />
          <CommunityProactiveCoachRows coach={coach} />
        </SettingsGroup>
      ) : null}

      {props.communityId && props.ensureSession ? (
        <WebCommunityAiRulesEditor
          communityId={props.communityId}
          session={props.session ?? null}
          ensureSession={props.ensureSession}
        />
      ) : null}
    </>
  );
}
