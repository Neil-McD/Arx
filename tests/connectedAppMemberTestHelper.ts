import { convexTest } from "convex-test";
import { expect } from "vitest";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { api } from "../convex/_generated/api";
import { pkceS256Challenge } from "../convex/connectedApps";
import schema from "../convex/schema";

const modules = import.meta.glob(["../convex/**/*.ts", "!../convex/**/*.test.ts"]);
export const redirectUri = "https://example.com/callback";
const verifier = "a".repeat(64);
export const read = "member:read";

export async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const now = Date.now();
    const times = { createdAt: now, updatedAt: now };
    async function createUser(handle: string) {
      const userId = await ctx.db.insert("users", {
        authSubject: handle, handle, normalizedHandle: handle, displayName: handle,
        email: handle + "@example.com", emailVerifiedAt: now, ...times,
      });
      await ctx.db.insert("userProfileDetails", { userId, displayName: handle, ...times });
      for (const doc of PLATFORM_LEGAL_DOCUMENTS) {
        await ctx.db.insert("legalAcceptances", {
          userId, documentKey: doc.key, documentVersion: doc.version, source: "account_setup",
          acceptedAt: now, createdAt: now,
        });
      }
      return userId;
    }
    const ownerId = await createUser("owner");
    const userId = await createUser("member");
    await createUser("visitor");
    const community = {
      ownerId, name: "Test Club", lifecycleStatus: "active", lifecycleGeneration: 0,
      visibility: "published", inferenceFundingPolicy: "managed_required", entryPolicy: "open",
      activeMemberCount: 1, ...times,
    } as const;
    const communityId = await ctx.db.insert("communities", { slug: "club", ...community });

    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId, role: "member", accessSource: "free_grant", state: "active",
      activationSequence: 1, activatedAt: now, ...times,
    });
    return { ownerId, userId, communityId, membershipId };
  });
  const owner = t.withIdentity({ subject: "owner" });
  const member = t.withIdentity({ subject: "member" });
  const visitor = t.withIdentity({ subject: "visitor" });
  const register = (communityId = ids.communityId) => owner.mutation(api.connectedApps.registerConnectedApp, {
    communityId, name: "Client", redirectUrls: [redirectUri],
  });
  const app = await register();
  const auth = { clientId: app.app_id, redirectUri, codeChallenge: await pkceS256Challenge(verifier), codeChallengeMethod: "S256" };
  const approve = (subject = member, client = app, scope = read) => subject.mutation(api.connectedApps.approveConnectedAppAuthorization, {
    ...auth, clientId: client.app_id, scope,
  });
  const exchange = (code: string, secret = app.secret) => t.fetch("/apps/v1/oauth/token", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", redirect_uri: redirectUri, code, code_verifier: verifier }),
  });
  const mint = async (subject = member, client = app, scope = read) => {
    const { code } = await approve(subject, client, scope);
    const result = await exchange(code, client.secret);
    expect(result.status).toBe(200);
    return (await result.json()).member_token as string;
  };
  const me = (token?: string, secret: string | null = app.secret) => t.fetch("/apps/v1/member/me", {
    headers: {
      ...(secret ? { authorization: "Bearer " + secret } : {}),
      ...(token ? { "X-Polynet-Member-Token": token } : {}),
    },
  });
  const revoke = (token: string, secret = app.secret) => t.fetch("/apps/v1/oauth/revoke", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return { t, ...ids, owner, member, visitor, register, app, auth, approve, exchange, mint, me, revoke };
}

export async function denied(result: Response, code: string, status = 401) {
  expect(result.status).toBe(status);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.has("access-control-allow-origin")).toBe(false);
  expect(await result.json()).toMatchObject({ error: {
    code, request_id: expect.stringMatching(/^req_/), message: expect.any(String),
  } });
}
