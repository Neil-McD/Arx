export const CONNECTED_APP_MEMBER_SCOPES = [
  "member:read",
  "member:write",
  "guide:chat",
] as const;

export type MemberScope = (typeof CONNECTED_APP_MEMBER_SCOPES)[number];

export type AccessTier = {
  key: string;
  name: string;
};

export type MemberAccess = {
  allowed: boolean;
  tier: AccessTier | null;
  grants: string[];
};

export type OAuthUser = {
  id: string;
  email: string;
  email_verified: boolean;
  name: string | null;
  avatar_url: string | null;
};

export type IdentityGrant = {
  user: OAuthUser;
  access: MemberAccess;
};

export type MemberGrant = IdentityGrant & {
  member_token: string;
  token_type: "PolynetMember";
  expires_in: number;
  scope: string;
};

export type MemberMe = {
  user: {
    id: string;
    name: string | null;
    avatar_url: string | null;
  };
  community: {
    slug: string;
    name: string;
  };
  access: {
    allowed: true;
    tier: AccessTier | null;
    grants: string[];
  };
  scopes: MemberScope[];
  guide: {
    available: boolean;
    name: string;
  };
};

export type PolynetErrorPayload = {
  error?:
    | string
    | {
        code?: string;
        message?: string;
        request_id?: string;
        retry_after_ms?: number;
      };
};

export type RequestOptions = {
  signal?: AbortSignal;
};

export type WriteOptions = {
  idempotencyKey: string;
  signal?: AbortSignal;
};
