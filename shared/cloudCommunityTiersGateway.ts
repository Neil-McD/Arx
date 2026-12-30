// Tiers and grants (convex/communityTiers.ts; one door, docs/specs/builder-modalities-v0.md).
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";

export type CloudCommunityTier = {
  key: string;
  name: string;
  rank: number;
  grants: string[];
  /** The pods this plan includes: its holders have a seat in each. */
  pod_channel_ids?: string[];
  base: boolean;
  archived: boolean;
  external_app_id?: string;
  external_source?: boolean;
  sync?: { id: string; provider: "stripe" | "whop"; offer: string; url: string | null; webhook: boolean;
    last_success: number | null; failed: boolean; disconnected: boolean };
  monthly_amount_base_units: number | null;
  currency: string;
  members: number;
};

type TiersCall = { session: unknown; communityId: string };

export type CommunityPlanSettings = {
  tiers: CloudCommunityTier[];
  private_checkout_app?: { id: string; name: string };
  private_plan?: string;
  external_apps?: { id: string; name: string }[];
  paid_joins_closed?: boolean;
  mixed_checkout?: boolean;
  can_sync?: boolean;
  can_manage_sources?: boolean;
};

export async function fetchCloudCommunityTiers(params: TiersCall): Promise<CloudCommunityTier[]> {
  const settings = await fetchCloudCommunityPlanSettings(params);
  return settings.paid_joins_closed ? [] : settings.tiers.filter(tier => !tier.external_app_id && !tier.external_source && !tier.sync);
}

export async function fetchCloudCommunityPlanSettings(params: TiersCall): Promise<CommunityPlanSettings> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  const result = await client.query("communityTiers:listCommunityTiers" as any, { authSubject, communityId: params.communityId });
  return Array.isArray(result?.tiers) ? result : { tiers: [] };
}

export async function saveCloudCommunityTier(params: TiersCall & { key?: string; name: string; grants: string[]; monthlyAmountBaseUnits?: number; podChannelIds?: string[]; exclusiveCheckoutAppId?: string; externalAppId?: string; closePaidJoins?: boolean; keepNativeJoins?: boolean; mixed?: boolean }): Promise<{ key: string }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  if (params.exclusiveCheckoutAppId || (params.externalAppId && !params.mixed))
    await client.action("communityCheckoutApproval:reconcilePrior" as any, {
      authSubject, communityId: params.communityId, ...(params.externalAppId && { externalAppId: params.externalAppId }),
    });
  return await client.mutation("communityTiers:saveCommunityTier" as any, {
    authSubject, communityId: params.communityId, name: params.name, grants: params.grants,
    ...(params.externalAppId && { externalAppId: params.externalAppId, ...(params.keepNativeJoins ? { keepNativeJoins: true } : { closePaidJoins: params.closePaidJoins }) }),
    ...(params.exclusiveCheckoutAppId ? { exclusiveCheckoutAppId: params.exclusiveCheckoutAppId } : {}),
    ...(params.key ? { key: params.key } : {}),
    ...(typeof params.monthlyAmountBaseUnits === "number" ? { monthlyAmountBaseUnits: params.monthlyAmountBaseUnits } : {}),
    ...(params.podChannelIds ? { podChannelIds: params.podChannelIds } : {}),
  });
}

export async function archiveCloudCommunityTier(params: TiersCall & { key: string }): Promise<void> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  await client.mutation("communityTiers:archiveCommunityTier" as any, { authSubject, communityId: params.communityId, key: params.key });
}

export async function connectBillingSource(params: TiersCall & {
  provider: "stripe" | "whop"; offer: string; key: string; webhook?: string; replace?: string; mixed?: boolean;
  name: string; grants: string[]; podChannelIds: string[];
}) {
  const { session, mixed, ...args } = params;
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(session as any);
  if (!mixed && !args.replace) await client.action("communityCheckoutApproval:reconcilePrior" as any, {
    authSubject, communityId: args.communityId, providerSetup: true,
  });
  await client.action("externalBilling:connect" as any, { authSubject, ...args, keepNativeJoins: true });
}

export async function manageBillingSource(params: TiersCall & { id: string; operation: "refresh" | "disconnect" }) {
  const { session, ...args } = params;
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(session as any);
  await client.mutation("externalBilling:manage" as any, { authSubject, ...args });
}
