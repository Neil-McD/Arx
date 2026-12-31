import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import { executePolynetCanonicalTool } from "./polynetCanonicalExecutor";
import { MCP_SERVER_INSTRUCTIONS } from "../shared/aiPostingRules";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const NOW = Date.now();

function execCtx(t: ReturnType<typeof convexTest>, subject: string) {
  const authed = t.withIdentity({ subject });
  return {
    runQuery: (fn: any, args: any) => authed.query(fn, args),
    runMutation: (fn: any, args: any) => authed.mutation(fn, args),
    runAction: (fn: any, args: any) => authed.action(fn, args),
  };
}

test("external MCP exposes /docs/ and builder plans.json + apps.json (fail-closed for non-builders and never exposing secrets)", async () => {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert("users", {
      authSubject: "owner-sub", displayName: "Owner", handle: "owner", normalizedHandle: "owner",
      email: "owner@example.com", normalizedEmail: "owner@example.com", emailVerifiedAt: NOW,
      createdAt: NOW, updatedAt: NOW,
    });
    const memberId = await ctx.db.insert("users", {
      authSubject: "member-sub", displayName: "Member", handle: "member", normalizedHandle: "member",
      email: "member@example.com", normalizedEmail: "member@example.com", emailVerifiedAt: NOW,
      createdAt: NOW, updatedAt: NOW,
    });
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "eon-mcp", name: "Eon MCP", lifecycleStatus: "active", lifecycleGeneration: 0,
      visibility: "published", inferenceFundingPolicy: "managed_required", entryPolicy: "open",
      activeMemberCount: 2, createdAt: NOW, updatedAt: NOW,
    } as any);
    await ctx.db.insert("communityMemberships", {
      communityId, userId: ownerId, role: "admin", accessSource: "free_grant", state: "active",
      activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
    } as any);
    await ctx.db.insert("communityMemberships", {
      communityId, userId: memberId, role: "member", accessSource: "free_grant", state: "active",
      activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
    } as any);
    await ctx.db.insert("communityTiers", {
      communityId, key: "setter", name: "Setter", rank: 1, grants: ["de:setter"], createdAt: NOW, updatedAt: NOW,
    });
    return { ownerId, memberId, communityId };
  });

  const registered = await t.withIdentity({ subject: "owner-sub" }).mutation(api.connectedApps.registerConnectedApp, {
    communityId: ids.communityId,
    name: "DE Backend",
    appUrl: "https://app.example.com",
    webhookUrl: "https://app.example.com/webhook?token=secret_query",
  });

  const call = (subject: string, userId: any, toolName: "polynet_list" | "polynet_read" | "polynet_search", path: string, principalKind: "external_mcp" | "community_agent" = "external_mcp") =>
    executePolynetCanonicalTool({
      ctx: execCtx(t, subject),
      authSubject: subject,
      userId: String(userId),
      principalKind,
      evidenceSurface: "external_mcp",
      toolName,
      input: { path, ...(toolName === "polynet_search" ? { query: "verify a paid membership", limit: 1 } : {}) },
    });

  // 1. Root lists /docs/, /docs/ lists guides, and polynet_read reads raw guide markdown.
  const rootRes: any = await call("owner-sub", ids.ownerId, "polynet_list", "/");
  expect(rootRes.ok).toBe(true);
  expect(rootRes.value.entries.some((e: any) => e.path === "/docs/")).toBe(true);

  const docsList: any = await call("owner-sub", ids.ownerId, "polynet_list", "/docs/");
  expect(docsList.ok).toBe(true);
  expect(docsList.value.entries.some((e: any) => e.path === "/docs/guides/build-a-connected-member-app.md")).toBe(true);
  expect(docsList.value.entries.some((e: any) => e.path === "/docs/guides/connect-your-app.md")).toBe(true);

  const guideDoc: any = await call("owner-sub", ids.ownerId, "polynet_read", "/docs/guides/build-a-connected-member-app.md");
  expect(guideDoc.ok).toBe(true);
  expect(guideDoc.value.body).toContain("@polynet/app-sdk/browser");

  const missingDoc: any = await call("owner-sub", ids.ownerId, "polynet_read", "/docs/guides/nope.md");
  expect(missingDoc.ok).toBe(false);
  expect(missingDoc.code).toBe("semantic_not_found");

  // Community agent cannot read /docs/.
  const agentDocs: any = await call("owner-sub", ids.ownerId, "polynet_list", "/docs/", "community_agent");
  expect(agentDocs.ok).toBe(false);

  const search: any = await call("member-sub", ids.memberId, "polynet_search", "/docs/");
  expect(search.ok).toBe(true);
  expect(search.value.results).toMatchObject([{
    path: "/docs/guides/connect-your-app.md",
    url: "https://www.polynet.ai/docs/guides/connect-your-app#verify-a-paid-membership",
  }]);
  const { path, offset, limit, revision } = search.value.results[0];
  const section: any = await executePolynetCanonicalTool({
    ctx: execCtx(t, "member-sub"),
    authSubject: "member-sub",
    userId: ids.memberId,
    principalKind: "external_mcp",
    evidenceSurface: "external_mcp",
    toolName: "polynet_read",
    input: { path, offset, limit },
  });
  expect(section.value.body.startsWith("### Verify a paid membership")).toBe(true);
  expect(section.value.body.length).toBe(limit);
  expect(revision).toBeTruthy();
  expect(section.value.revision).toBe(revision);
  expect((await call("owner-sub", ids.ownerId, "polynet_search", "/docs/", "community_agent")).ok).toBe(false);
  expect((await call("owner-sub", ids.ownerId, "polynet_search", "/docs/internal")).ok).toBe(false);

  // 2. Owner lists builder/ and reads builder/plans.json + builder/apps.json (zero secrets).
  const builderDir: any = await call("owner-sub", ids.ownerId, "polynet_list", "/communities/eon-mcp/builder/");
  expect(builderDir.ok).toBe(true);
  const paths = builderDir.value.entries.map((e: any) => e.path);
  expect(paths).toContain("/communities/eon-mcp/builder/plans.json");
  expect(paths).toContain("/communities/eon-mcp/builder/apps.json");

  const plansDoc: any = await call("owner-sub", ids.ownerId, "polynet_read", "/communities/eon-mcp/builder/plans.json");
  expect(plansDoc.ok).toBe(true);
  const plansPayload = JSON.parse(plansDoc.value.body);
  expect(plansPayload.checkout).toMatchObject({
    status: "none", entry: "open", paid_joins_closed: false, provider: null, selling: false, plans: [],
  });
  expect(
    plansPayload.tiers.some(
      (tier: any) =>
        tier.key === "setter" &&
        tier.grants.includes("community") &&
        tier.grants.includes("de:setter"),
    ),
  ).toBe(true);

  const appsDoc: any = await call("owner-sub", ids.ownerId, "polynet_read", "/communities/eon-mcp/builder/apps.json");
  expect(appsDoc.ok).toBe(true);
  expect(appsDoc.value.body).not.toContain(registered.secret);
  expect(appsDoc.value.body).not.toContain("secret_query");
  const appsPayload = JSON.parse(appsDoc.value.body);
  expect(appsPayload.apps).toHaveLength(1);
  expect(appsPayload.apps[0]).toMatchObject({
    app_id: registered.app_id,
    name: "DE Backend",
    client_kind: "confidential",
    app_url: "https://app.example.com",
    webhook_url: "https://app.example.com/webhook",
  });

  // 3. Regular members fail closed on both builder/plans.json and builder/apps.json.
  for (const path of ["/communities/eon-mcp/builder/plans.json", "/communities/eon-mcp/builder/apps.json"]) {
    const denied: any = await call("member-sub", ids.memberId, "polynet_read", path);
    expect(denied.ok).toBe(false);
    expect(denied.code).toBe("semantic_not_found");
  }

  // 4. MCP_SERVER_INSTRUCTIONS splits member vs builder lanes cleanly.
  expect(MCP_SERVER_INSTRUCTIONS).toContain("Member lane");
  expect(MCP_SERVER_INSTRUCTIONS).toContain("Builder lane");
  expect(MCP_SERVER_INSTRUCTIONS).toContain("/communities/<slug>/builder/plans.json");
});
