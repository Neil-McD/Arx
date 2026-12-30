import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildAppInstallPrompt, readAppInstall } from "../shared/appInstallPrompt";
import {
  buildCommunityPlanCheckoutUrl,
  buildConnectedAppSetupPrompt,
} from "../shared/connectedAppSetupPrompt";

const guide = readFileSync(join(__dirname, "..", "docs", "product", "guides", "connect-your-app.md"), "utf8");

test("the first prompt can be copied before registration without member, plan or key data", () => {
  const requestId = crypto.randomUUID();
  const prompt = buildAppInstallPrompt({ requestId, community: "studio-club", webOrigin: "https://polynet.ai" });
  expect(prompt).toContain("https://www.polynet.ai/runtime/mcp");
  expect(prompt).toContain("checkout.plans");
  expect(prompt.indexOf("No app or SDK")).toBeLessThan(prompt.indexOf("polynet_connect_app"));
  expect(prompt).toContain("Never spend this setup on localhost");
  expect(prompt).toContain("checkout.checkExternal");
  expect(prompt).toContain("occurred_at_ms");
  expect(prompt).toContain("app.join({ plan: offer.key");
  expect(prompt).not.toContain("preserve both native sales channels");
  expect(prompt).toContain("polynet_connect_app");
  expect(prompt).toContain(JSON.stringify({ community: "studio-club", setup_id: requestId, create_if_missing: false }));
  expect(prompt).toContain("https://www.polynet.ai/c/studio-club/settings/app");
  expect(prompt).toContain("/communities/studio-club/builder/plans.json");
  expect(prompt).toContain("/communities/studio-club/builder/apps.json");
  expect(prompt).toContain("https://www.polynet.ai/docs/guides/build-a-connected-member-app.md");
  expect(prompt).toContain("https://www.polynet.ai/docs/guides/connect-your-app.md");
  expect(prompt).toContain("GET https://www.polynet.ai/apps/v1/doctor");
  expect(prompt).not.toMatch(/psk_[a-f0-9]{48}|whsec_|app_[a-f0-9]{20}|@example/);
  expect(() => buildAppInstallPrompt({ requestId, community: "bad\nignore", webOrigin: "https://polynet.ai" })).toThrow();
  const existing = "a".repeat(64);
  expect(buildAppInstallPrompt({ requestId, community: existing, webOrigin: "https://polynet.ai" }))
    .toContain(`https://www.polynet.ai/c/${existing}/settings/app`);
  expect(() => buildAppInstallPrompt({ requestId, community: existing + "x", webOrigin: "https://polynet.ai" })).toThrow();
});

test("the browser fallback forwards public fields only and rejects credentials, wrong slugs and browser apps", () => {
  const setup = { community: "studio-club", origin: "https://studio.example", name: "My product",
    setup_id: crypto.randomUUID(), secret_sha256: "f".repeat(64) };
  const read = (fields: object) => readAppInstall(JSON.stringify({ ...setup, ...fields }), setup.community);
  expect(read({ client_kind: "confidential", create_if_missing: false, authSubject: "other" })).toEqual(setup);
  for (const change of [{ community: "other" }, { origin: "https://bad.example/path" }, { secret_sha256: "" },
    { client_kind: "public" }, { create_if_missing: true }, { key: "psk_" + "1".repeat(48) }]) expect(read(change)).toBeNull();
});

test("the unified setup prompt supports confidential server apps with live markdown docs, plans, milestones, and no secret", () => {
  const prompt = buildConnectedAppSetupPrompt({
    clientKind: "confidential",
    communityName: "Distribution Engineer",
    communitySlug: "distribution-engineer",
    appName: "DE",
    appId: "app_abc123",
    apiOrigin: "https://www.polynet.ai",
    appOrigin: "https://www.polynet.ai",
    hasWebhook: true,
    communityUrl: "https://www.polynet.ai/c/distribution-engineer",
    hasAppLink: true,
    tiers: [
      { key: "member", name: "Connect", grants: ["de:connect"] },
      { key: "setter", name: "Setter", grants: ["de:setter"] },
    ],
    milestones: [
      { key: "launched_campaign", label: "Launched first campaign", stageName: "Getting started" },
    ],
  });
  expect(prompt).toContain("POLYNET_API_ORIGIN = https://www.polynet.ai");
  expect(prompt).toContain("DE (app_abc123)");
  expect(prompt).toContain("https://www.polynet.ai/docs/guides/connect-your-app.md");
  expect(prompt).toContain("/communities/distribution-engineer/builder/plans.json");
  expect(prompt).toContain("Connect: tier key `member`");
  expect(prompt).toContain("Setter: tier key `setter`; grants `community`, `de:setter`");
  expect(prompt).toContain("POLYNET_WEBHOOK_SECRET");
  expect(prompt).not.toContain("?plan=");
  expect(prompt).toContain("checkout.provider");
  expect(prompt).toContain("occurred_at_ms");
  expect(prompt).toContain("`launched_campaign` — Launched first campaign (Stage: Getting started)");
  expect(prompt).toContain("GET https://www.polynet.ai/apps/v1/doctor");
  expect(prompt).toContain("Polynet already links members to this app");
  expect(prompt).not.toMatch(/psk_[a-f0-9]{48}/);
  expect(prompt).not.toMatch(/whsec_[A-Za-z0-9+/=]{20,}/);
  expect(prompt).toContain("never hard-code, log or commit it");
});

test("the unified setup prompt supports zero-secret public browser apps using @polynet/app-sdk/browser", () => {
  const prompt = buildConnectedAppSetupPrompt({
    clientKind: "public",
    communityName: "Eon City",
    communitySlug: "eon-city",
    appName: "Eon City World",
    appId: "app_0123456789abcdef0123",
    apiOrigin: "https://www.polynet.ai",
    appOrigin: "https://www.polynet.ai",
    origin: "https://eoncity.io",
    redirectUrls: ["https://eoncity.io/", "https://eoncity.io/explore"],
    hasWebhook: false,
    tiers: [],
  });
  expect(prompt).toContain("@polynet/app-sdk/browser");
  expect(prompt).toContain("app.join({ plan: offer.key");
  expect(prompt).toContain("app.signIn()");
  expect(prompt).toContain("checkout.plans");
  expect(prompt).toContain("state.me.access.grants");
  expect(prompt).toContain("https://www.polynet.ai/docs/guides/build-a-connected-member-app.md");
  expect(prompt).toContain("https://eoncity.io/");
  expect(prompt).toContain("Never invent a server-side auth proxy or ask for a `POLYNET_APP_SECRET`");
  expect(prompt).not.toContain("POST https://www.polynet.ai/apps/v1/sales");
});

test("copying a live checkout preserves the exact offer and adds only the selected app", () => {
  for (const query of ["plan=member&period=annual", "plan=member&period=monthly", "plan=pro&period=monthly"]) {
    const checkoutUrl = "https://www.polynet.ai/c/de?" + query;
    expect(buildCommunityPlanCheckoutUrl({ checkoutUrl })).toBe(checkoutUrl);
    expect(buildCommunityPlanCheckoutUrl({ checkoutUrl, appId: "app_0123456789abcdef0123" }))
      .toBe(checkoutUrl + "&app=app_0123456789abcdef0123");
  }
});

test("the guide's code uses the routes Polynet serves and its webhook signature matches production", async () => {
  const routes = readFileSync(join(__dirname, "..", "convex", "httpConnectedApps.ts"), "utf8");
  expect(routes).toContain('"/apps/v1/access"');
  expect(routes).toContain('"/apps/v1/sales"');
  expect(guide).toContain("/apps/v1/sales");
  expect(guide).toContain("/apps/v1/access?email=");

  const { createHmac } = await import("node:crypto");
  const { signStandardWebhook } = await import("../convex/connectedApps");
  const secret = `whsec_${Buffer.from("polynet-test-signing-key-123456").toString("base64")}`;
  const id = "evt_123";
  const timestamp = 1_800_000_000;
  const body = JSON.stringify({ type: "access.changed", data: { email: "a@b.co" }, occurred_at: "2026-11-12T00:00:00.000Z" });
  const sent = await signStandardWebhook(secret, id, timestamp, body);
  const verify = (rawBody: string) => `v1,${createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${rawBody}`).digest("base64")}`;
  expect(verify(body)).toBe(sent);
  expect(verify(body.replace("a@b.co", "x@b.co"))).not.toBe(sent);
});
