// Client gateway for per-community onboarding (convex/communityOnboarding.ts).
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";
import type {
  CommunityOnboardingArrival,
  CommunityOnboardingSettingsView,
  OnboardingChatMessage,
  OnboardingChatTurnResult,
  OnboardingFactKind,
  OnboardingPersistedPlanStep,
} from "./communityOnboarding";

export async function fetchMemberOnboardingArrival(params: {
  session: unknown;
  communityId: string;
}): Promise<CommunityOnboardingArrival | null> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return (
    (await client.query("communityOnboarding:getMemberOnboardingArrival" as any, {
      authSubject,
      communityId: params.communityId,
    })) ?? null
  );
}

export async function sendMemberOnboardingChatTurn(params: {
  session: unknown;
  communityId: string;
  messages: OnboardingChatMessage[];
}): Promise<OnboardingChatTurnResult> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.action(
    "communityOnboarding:sendMemberOnboardingChatTurn" as any,
    {
      authSubject,
      communityId: params.communityId,
      messages: params.messages,
    },
  );
}

export async function dismissMemberOnboardingArrival(params: {
  session: unknown;
  communityId: string;
}): Promise<{ ok: boolean; status: string }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.mutation(
    "communityOnboarding:dismissMemberOnboardingArrival" as any,
    {
      authSubject,
      communityId: params.communityId,
    },
  );
}

export async function skipMemberConciergeOnboarding(params: {
  session: unknown;
  communityId: string;
}): Promise<{ ok: boolean; status: string }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.mutation(
    "communityOnboarding:skipMemberConciergeOnboarding" as any,
    {
      authSubject,
      communityId: params.communityId,
    },
  );
}

export async function completeMemberConciergeOnboarding(params: {
  session: unknown;
  communityId: string;
  facts: Array<{ kind: OnboardingFactKind; body: string }>;
  startingPlanSteps: OnboardingPersistedPlanStep[];
  postIntro?: boolean;
  introPostText?: string | null;
  closingReply?: string | null;
  chatMessages?: OnboardingChatMessage[];
}): Promise<{
  ok: boolean;
  facts_saved: number;
  intro_posted: boolean;
  intro_channel_name: string | null;
}> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.mutation(
    "communityOnboarding:completeMemberConciergeOnboarding" as any,
    {
      authSubject,
      communityId: params.communityId,
      facts: params.facts,
      startingPlanSteps: params.startingPlanSteps.map((step) => ({
        key: step.key,
        kind: step.kind,
        title: step.title,
        detail: step.detail,
        targetKind: step.target_kind,
        ...(step.target_value ? { targetValue: step.target_value } : {}),
      })),
      ...(params.postIntro ? { postIntro: true } : {}),
      ...(params.introPostText ? { introPostText: params.introPostText } : {}),
      ...(params.closingReply ? { closingReply: params.closingReply } : {}),
      ...(params.chatMessages && params.chatMessages.length > 0
        ? { chatMessages: params.chatMessages }
        : {}),
    },
  );
}

export async function toggleMemberOnboardingStep(params: {
  session: unknown;
  communityId: string;
  stepKey: string;
  completed: boolean;
}): Promise<{ ok: boolean; steps: OnboardingPersistedPlanStep[] }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.mutation(
    "communityOnboarding:toggleMemberOnboardingStep" as any,
    {
      authSubject,
      communityId: params.communityId,
      stepKey: params.stepKey,
      completed: params.completed,
    },
  );
}

export async function fetchCommunityOnboardingSettings(params: {
  session: unknown;
  communityId: string;
}): Promise<CommunityOnboardingSettingsView> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.query(
    "communityOnboarding:getCommunityOnboardingSettings" as any,
    {
      authSubject,
      communityId: params.communityId,
    },
  );
}

export async function updateCommunityOnboardingSettings(params: {
  session: unknown;
  communityId: string;
  welcomeNote: string | null;
  learningFocus?: string | null;
  introPostEnabled?: boolean;
  introChannelId?: string | null;
}): Promise<CommunityOnboardingSettingsView> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.mutation(
    "communityOnboarding:updateCommunityOnboardingSettings" as any,
    {
      authSubject,
      communityId: params.communityId,
      welcomeNote: params.welcomeNote ?? "",
      ...(params.learningFocus !== undefined
        ? { learningFocus: params.learningFocus ?? "" }
        : {}),
      ...(params.introPostEnabled !== undefined
        ? { introPostEnabled: params.introPostEnabled }
        : {}),
      ...(params.introChannelId !== undefined
        ? { introChannelId: params.introChannelId }
        : {}),
    },
  );
}

export async function previewCommunityOnboardingArrival(params: {
  session: unknown;
  communityId: string;
  welcomeNoteOverride?: string | null;
  learningFocusOverride?: string | null;
  introPostEnabledOverride?: boolean;
}): Promise<CommunityOnboardingArrival> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(
    params.session as any,
  );
  return await client.query(
    "communityOnboarding:previewCommunityOnboardingArrival" as any,
    {
      authSubject,
      communityId: params.communityId,
      ...(params.welcomeNoteOverride !== undefined
        ? { welcomeNoteOverride: params.welcomeNoteOverride ?? "" }
        : {}),
      ...(params.learningFocusOverride !== undefined
        ? { learningFocusOverride: params.learningFocusOverride ?? "" }
        : {}),
      ...(params.introPostEnabledOverride !== undefined
        ? { introPostEnabledOverride: params.introPostEnabledOverride }
        : {}),
    },
  );
}
