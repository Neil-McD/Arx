// Client gateway for per-community onboarding (convex/communityOnboarding.ts).
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";
import type {
  CommunityOnboardingArrival,
  CommunityOnboardingSettingsView,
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
    },
  );
}

export async function previewCommunityOnboardingArrival(params: {
  session: unknown;
  communityId: string;
  welcomeNoteOverride?: string | null;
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
    },
  );
}
