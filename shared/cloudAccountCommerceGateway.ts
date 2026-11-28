import { bootstrapGatewayAuthContext } from "./cloudGateway";
type CloudAccountCommerceGatewayParams<SessionT> = {
  session: SessionT;
};

// Gateway class: authenticated query/mutation bridge, caller-hardened session, fail-closed.

export async function startCloudConnectOnboarding<SessionT>(
  params: CloudAccountCommerceGatewayParams<SessionT> & {
    context: "account" | "community";
    communitySlug?: string | null;
    country?: string | null;
    mode?: "express" | "standard";
  },
): Promise<{ url?: unknown }> {
  const { client, authSubject } = await bootstrapGatewayAuthContext(params.session);
  return (await client.action("creatorCommerce:startConnectOnboarding" as any, {
    authSubject,
    context: params.context,
    communitySlug: params.communitySlug ?? undefined,
    country: params.country ?? undefined,
    ...(params.mode ? { mode: params.mode } : {}),
  })) as {
    url?: unknown;
  };
}

export async function completeCloudStandardConnectOAuth<SessionT>(
  params: CloudAccountCommerceGatewayParams<SessionT> & {
    code: string;
    state: string;
  },
): Promise<
  | { ok: true; status: string; redirectPath: string }
  | { ok: false; error: string; redirectPath: string }
> {
  const { client, authSubject } = await bootstrapGatewayAuthContext(params.session);
  return (await client.action("creatorCommerce:completeStandardConnectOAuth" as any, {
    authSubject,
    code: params.code,
    state: params.state,
  })) as
    | { ok: true; status: string; redirectPath: string }
    | { ok: false; error: string; redirectPath: string };
}

// Back from Stripe's setup: Polynet reads the payout account from Stripe now.
export async function refreshCloudConnectAccount<SessionT>(
  params: CloudAccountCommerceGatewayParams<SessionT>,
): Promise<void> {
  const { client, authSubject } = await bootstrapGatewayAuthContext(params.session);
  await client.action("creatorCommerce:refreshMyStripeConnectAccount" as any, { authSubject });
}
