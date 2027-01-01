// Connected apps (convex/connectedApps.ts; one door, docs/specs/builder-modalities-v0.md).
import type { ConnectedAppMemberScope } from "./connectedAppMemberScopes";
import type { AppInstall } from "./appInstallPrompt";
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";

export type CloudConnectedApp = {
  app_id: string;
  name: string;
  webhook_url: string | null;
  app_url: string | null;
  redirect_urls: string[];
  client_kind?: "public" | "confidential";
  allowed_origins?: string[];
  secret_hint: string;
  created_at: string;
};
export type CloudCommunityAppLink = { name: string; url: string };
export type ConnectedAppAuthorizeContext =
  | {
      ok: true;
      redirect_uri: string;
      client_kind: "public" | "confidential";
      session_ttl_seconds: number;
      desktop_ttl_seconds?: number;
      can_join_inline?: boolean;
      already_approved?: boolean;
      scopes?: ConnectedAppMemberScope[];
      app: { app_id: string; name: string; app_url: string | null };
      community: { slug: string; name: string };
      user: { email: string | null; email_verified: boolean; display_name: string | null; is_blocked: boolean; setup_required?: boolean };
      access: { allowed: boolean; tier: { key: string; name: string } | null; grants: string[] };
    }
  | { ok: false; error: "invalid_client" | "invalid_redirect_uri" | "invalid_pkce" | "invalid_scope" };
type AppsCall = { session: unknown; communityId: string };

async function client(session: unknown) {
  return await bootstrapConvexAuthenticatedClient(session as any);
}

export type ConnectedAppOffer = {
  key: string;
  title: string;
  price: string;
  billing_period: "monthly" | "annual";
  checkout_url: string;
};

export type DesktopAccess =
  | { status: "available" }
  | { status: "full" }
  | { status: "conflict"; name: string }
  | { status: "enabled"; appId: string; communityUrl: string };

export async function enableCloudDesktopAccess(params: AppsCall): Promise<void> {
  const { client: convex, authSubject } = await client(params.session);
  await convex.mutation("connectedApps:enableDesktopAccess" as any, { authSubject, communityId: params.communityId });
}

export async function fetchCloudConnectedApps(params: AppsCall): Promise<{
  apps: CloudConnectedApp[]; offers: ConnectedAppOffer[]; desktop?: DesktopAccess;
}> {
  const { client: convex, authSubject } = await client(params.session);
  const result = await convex.query("connectedApps:listConnectedApps" as any, { authSubject, communityId: params.communityId });
  return {
    apps: Array.isArray(result?.apps) ? result.apps : [],
    desktop: result?.desktop,
    offers: Array.isArray(result?.checkout_plans) ? result.checkout_plans : [],
  };
}

// The secret and signing secret come back this once.
export async function registerCloudConnectedApp(params: AppsCall & { name: string; webhookUrl?: string; appUrl?: string; redirectUrls?: string[] }): Promise<{ app_id: string; secret: string; webhook_signing_secret: string }> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:registerConnectedApp" as any, {
    authSubject, communityId: params.communityId, name: params.name,
    ...(params.webhookUrl ? { webhookUrl: params.webhookUrl } : {}),
    ...(params.appUrl ? { appUrl: params.appUrl } : {}),
    ...(params.redirectUrls?.length ? { redirectUrls: params.redirectUrls } : {}),
  });
}

export async function registerCloudPublicConnectedApp(params: AppsCall & {
  origin: string; name?: string; redirectPaths?: string[];
}): Promise<{ client_id: string; name: string; client_kind: "public"; allowed_origins: string[]; redirect_urls: string[] }> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:registerPublicConnectedApp" as any, {
    authSubject, communityId: params.communityId, origin: params.origin,
    ...(params.name !== undefined ? { name: params.name } : {}),
    ...(params.redirectPaths !== undefined ? { redirectPaths: params.redirectPaths } : {}),
  });
}

// Members: the community's apps to open from its left column.
export async function fetchCloudCommunityAppLinks(params: AppsCall): Promise<CloudCommunityAppLink[]> {
  const { client: convex, authSubject } = await client(params.session);
  const result = await convex.query("connectedApps:listCommunityAppLinks" as any, { authSubject, communityId: params.communityId });
  return Array.isArray(result?.apps) ? result.apps : [];
}

export async function beginCloudAppSetup(params: AppsCall & { requestId: string }): Promise<void> {
  const { client: convex, authSubject } = await client(params.session);
  await convex.mutation("connectedApps:beginAppSetup" as any, { authSubject, communityId: params.communityId, requestId: params.requestId });
}

export async function finishCloudAppSetup(params: AppsCall & { input: AppInstall }): Promise<{ status: string }> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:finishAppSetup" as any, { ...params.input, authSubject, communityId: params.communityId });
}

export async function updateCloudConnectedApp(params: AppsCall & { appId: string; webhookUrl?: string; appUrl?: string; redirectUrls?: string[] }): Promise<{ webhook_signing_secret: string } | null> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:updateConnectedApp" as any, {
    authSubject, communityId: params.communityId, appId: params.appId,
    ...(params.webhookUrl !== undefined ? { webhookUrl: params.webhookUrl } : {}),
    ...(params.appUrl !== undefined ? { appUrl: params.appUrl } : {}),
    ...(params.redirectUrls !== undefined ? { redirectUrls: params.redirectUrls } : {}),
  });
}

export async function rotateCloudConnectedAppSecret(params: AppsCall & { appId: string }): Promise<{ secret: string }> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:rotateConnectedAppSecret" as any, { authSubject, communityId: params.communityId, appId: params.appId });
}

export async function revokeCloudConnectedApp(params: AppsCall & { appId: string }): Promise<void> {
  const { client: convex, authSubject } = await client(params.session);
  await convex.mutation("connectedApps:revokeConnectedApp" as any, { authSubject, communityId: params.communityId, appId: params.appId });
}

export async function fetchConnectedAppAuthorizeContext(params: {
  desktopPosting?: boolean;
  desktopReadSync?: boolean;
  desktopMembers?: boolean;
  desktopRenewal?: boolean;
  session: unknown;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope?: string;
}): Promise<ConnectedAppAuthorizeContext> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.query("connectedApps:getConnectedAppAuthorizeContext" as any, {
    authSubject,
    ...(params.desktopPosting ? { desktopPosting: true } : {}),
    ...(params.desktopReadSync ? { desktopReadSync: true } : {}),
    ...(params.desktopMembers ? { desktopMembers: true } : {}),
    ...(params.desktopRenewal ? { desktopRenewal: true } : {}),
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    ...(params.scope !== undefined ? { scope: params.scope } : {}),
  });
}

export async function approveConnectedAppAuthorization(params: {
  desktopPosting?: boolean;
  desktopReadSync?: boolean;
  desktopMembers?: boolean;
  desktopRenewal?: boolean;
  session: unknown;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope?: string;
  joinCommunity?: boolean;
}): Promise<{ code: string; redirect_uri: string }> {
  const { client: convex, authSubject } = await client(params.session);
  return await convex.mutation("connectedApps:approveConnectedAppAuthorization" as any, {
    authSubject,
    ...(params.desktopPosting ? { desktopPosting: true } : {}),
    ...(params.desktopReadSync ? { desktopReadSync: true } : {}),
    ...(params.desktopMembers ? { desktopMembers: true } : {}),
    ...(params.desktopRenewal ? { desktopRenewal: true } : {}),
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    ...(params.scope !== undefined ? { scope: params.scope } : {}),
    ...(params.joinCommunity ? { joinCommunity: true } : {}),
  });
}

export type DesktopSignIn = { id: string; app: string; community: string; createdAt: number; expiresAt: number; posting?: boolean; readSync?: boolean; members?: boolean };

export async function fetchDesktopSignIns(session: unknown): Promise<DesktopSignIn[]> {
  const { client: convex, authSubject } = await client(session);
  const rows = new Map<string, DesktopSignIn>();
  let cursor: string | null = null;
  do {
    const page: { signIns: DesktopSignIn[]; next: string | null } = await convex.query(
      "connectedApps:listMyDesktopSignIns" as any, { authSubject, ...(cursor ? { cursor } : {}) },
    );
    for (const row of page.signIns) rows.set(row.id, row);
    cursor = page.next;
  } while (cursor);
  return [...rows.values()];
}

export async function endDesktopSignIn(session: unknown, sessionId: string): Promise<void> {
  const { client: convex, authSubject } = await client(session);
  await convex.mutation("connectedApps:revokeMyDesktopSignIn" as any, { authSubject, sessionId });
}

// The native Mac Inbox: a person's own account approval (convex/macInbox.ts).
export type MacInboxConsent = { name: string | null; email: string | null; email_verified: boolean; setup_required: boolean };
export type MacInboxSignIn = { id: string; createdAt: number; expiresAt: number; start?: boolean };

export async function fetchMacInboxConsent(session: unknown): Promise<MacInboxConsent> {
  const { client: convex, authSubject } = await client(session);
  return await convex.query("macInbox:getMacInboxConsent" as any, { authSubject });
}

export async function approveMacInbox(session: unknown, params: { codeChallenge: string; remember: boolean; start?: true }): Promise<{ code: string }> {
  const { client: convex, authSubject } = await client(session);
  return await convex.mutation("macInbox:approveMacInbox" as any, { authSubject, ...params });
}

export async function fetchMacInboxSignIns(session: unknown): Promise<MacInboxSignIn[]> {
  const { client: convex, authSubject } = await client(session);
  return await convex.query("macInbox:listMyMacInboxSignIns" as any, { authSubject });
}

export async function endMacInboxSignIn(session: unknown, grantId: string): Promise<void> {
  const { client: convex, authSubject } = await client(session);
  await convex.mutation("macInbox:revokeMyMacInboxSignIn" as any, { authSubject, grantId });
}
