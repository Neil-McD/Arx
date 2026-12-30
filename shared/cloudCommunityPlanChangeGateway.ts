// A member's own plan, and changing it (convex/communityPlanChange.ts).
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";

export type CloudMyPlanOption = {
  key: string | null; name: string; includes: string[];
  amount_base_units: number; currency: string; currency_decimals: number; current: boolean;
};
export type CloudMyPlan = {
  member: boolean;
  can_change: boolean;
  can_upgrade?: boolean;
  community_slug?: string | null;
  reason: string | null;
  current: { key: string | null; name: string; includes: string[] } | null;
  plans: CloudMyPlanOption[];
};

export async function openCloudMemberBilling(params: { session: unknown; id: string; updatedAt: number; mode: "payment" | "refresh" }): Promise<{ url: string | null }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  return await client.action("communityMemberBilling:openMyBilling" as any, {
    authSubject, id: params.id, updatedAt: params.updatedAt, mode: params.mode,
  });
}

export async function stopCloudRefundedRenewal(params: {
  session: unknown; communityId: string; id: string; updatedAt: number; fullRefundAt: number;
}): Promise<void> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  const { communityId, id, updatedAt, fullRefundAt } = params;
  await client.mutation("communityMemberBilling:stopRefundedRenewal" as any, { authSubject, communityId, id, updatedAt, fullRefundAt });
}

export async function changeCloudMyCommunityPlan(params: { session: unknown; communityId: string; plan: string | null }): Promise<{ status: "changing" | "payment_problem" }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session as any);
  return await client.action("communityPlanChange:changeMyCommunityPlan" as any, { authSubject, communityId: params.communityId, plan: params.plan });
}
