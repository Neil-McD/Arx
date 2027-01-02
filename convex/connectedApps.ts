import { communityAtAddress } from "./communityAddresses";
// Connected apps (one door, slice 2a; docs/specs/builder-modalities-v0.md).
// A builder registers their own app with their community. The app asks one
// question, server to server with its secret: what does this person (by
// verified email) have here? It gets { allowed, tier, grants }, the answer
// worked out from billing when asked (communityTiers.resolveMemberGrants).
// When that may have changed, Polynet sends the app a signed, thin
// "access.changed" webhook and the app asks again. Grants never ride in a
// token, so nothing goes stale.
//
// Public browser clients never have either secret. For confidential clients,
// the app secret is stored only as its SHA-256. The webhook signing
// secret is stored as Polynet must sign with it (as Stripe does). Both are
// shown to the builder once in manual setup. In agent setup the app generates
// its own key and only sends the fingerprint. Webhooks are optional later.
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { createCommunityForOwner } from "./communityLifecycle";
import { takeAccessBudgets } from "./accessBudgets";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { loadAccountSetupStatusForUserId, requireAccountSetupCompleteForUser } from "./accountSetupCore";
import { normalizeSlug, getActiveCommunityBlock, getUniqueCommunityMembershipByPair, requireCommunityChatAccess, requireCommunityManager, resolveCommunityEntryPolicy } from "./communityCore";
import { APP_SDK_INSTALL } from "../shared/connectedAppSdk";
import { publicAdmission, publicAppOrigin } from "./communityOffers";
import { joinPublicCommunityInternal } from "./communityPublic";
import { communityMembershipRequiresManagerReapproval } from "./platformHomeCommunity";
import { sha256Hex, verifiedUserIdForEmail } from "./communityCheckoutBuyer";
import { describeCheckout, listEffectiveCommunityPlans, resolveMemberGrants } from "./communityTiers";
import { heldTiers } from "./communityHeldTiers";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";
import {
  pairwiseMemberId, connectedMemberBinding, connectedMemberMe, connectedMemberMeRead,
  memberSessionSeconds, memberCredentialArgs, allowsBrowserOrigin, allowsDesktopGrant, allowsDesktopGuide, validApprovalSeat, DESKTOP_SIGN_IN_SECONDS,
} from "./connectedAppMemberAccess";
import { rotateDesktopSession, listDesktopSignIns, revokeDesktopSignIn } from "./connectedAppDesktop";
import { connectedMemberContent, connectedMemberContentRead } from "./connectedAppMemberContent";
import { DESKTOP_CALLBACK, DESKTOP_ORIGIN, LIVE_CONNECTED_APP_MEMBER_SCOPES, parseConnectedAppScopes } from "../shared/connectedAppMemberScopes";
import { communityIsActive } from "../shared/communityLifecycle";

const APPS_MAX = 3;
const NAME_MAX = 60;
const REDIRECT_URLS_MAX = 5;
const REDIRECT_URL_MAX_CHARS = 512;
const AUTH_CODE_TTL_MS = 5 * 60_000;
const AUTH_CODE_RATE_WINDOW_MS = 60_000;
const AUTH_CODE_RATE_MAX = 20;
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
// Retries: 1 min, 5 min, 30 min, 2 h, 6 h, 24 h; then the delivery is kept as failed.
const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000];
const DELIVERY_TIMEOUT_MS = 10_000;

function randomToken(bytes = 24): string {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return Array.from(raw, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newAppSecret(): string { return `psk_${randomToken(24)}`; }
function newSigningSecret(): string { return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))}`; }
function newAuthCode(): string { return `pcode_${randomToken(24)}`; }

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function pkceS256Challenge(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const binary = Array.from(new Uint8Array(digest), (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isValidPkceChallenge(raw: string): boolean {
  return PKCE_CHALLENGE_PATTERN.test(raw);
}

export function isValidPkceVerifier(raw: string): boolean {
  return PKCE_VERIFIER_PATTERN.test(raw);
}

// Webhooks go to the builder's own server: https only, and never a local or
// private address (so Polynet can't be pointed at its own network).
export function webhookUrlIsAllowed(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  // "localhost." is localhost: trailing dots are dropped before any check.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[") || /^0x|^\d+$/.test(host)) return false;
  // The resolved address can't be checked from here (no DNS in this runtime).
  // What limits that: the body is fixed (an event id and an email), only the
  // status is read, and redirects are never followed.
  return host.includes(".");
}

// OAuth 2.1 callback URLs ("Sign in with Polynet"): browser redirects only.
// Public https URLs (no fragment, no credentials), plus loopback http for local dev.
export function redirectUrlIsAllowed(raw: string): boolean {
  const value = String(raw ?? "").trim();
  if (!value || value.length > REDIRECT_URL_MAX_CHARS) return false;
  if (/[\u0000-\u001f\u007f#]/.test(value)) return false;
  if (/^https?:\/\/[^/?#]*\.(?:[:/?#]|$)/i.test(value)) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.hash) return false;
  if (url.searchParams.has("code") || url.searchParams.has("state") || url.searchParams.has("error")) return false;
  const rawHost = url.hostname.toLowerCase();
  if (url.protocol === "http:") {
    return rawHost === "localhost" || rawHost === "127.0.0.1" || rawHost === "[::1]";
  }
  if (url.protocol !== "https:") return false;
  const host = rawHost.replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[") || /^0x|^\d+$/.test(host)) return false;
  return host.includes(".");
}

function normalizeRedirectUrls(rawList: string[] | undefined): string[] | undefined {
  if (rawList === undefined) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed) continue;
    if (!redirectUrlIsAllowed(trimmed)) throw new Error("connected_app_redirect_url_invalid");
    const canonical = new URL(trimmed).toString();
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
    if (out.length > REDIRECT_URLS_MAX) throw new Error("connected_app_redirect_urls_full");
  }
  return out;
}

// The app's own address, linked from the community: public https only.
function normalizeAppUrl(raw: string | undefined | null): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  if (!webhookUrlIsAllowed(value)) throw new Error("connected_app_url_invalid");
  return value;
}

function normalizeWebhookUrl(raw: string | undefined | null): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  if (!webhookUrlIsAllowed(value)) throw new Error("connected_app_webhook_url_invalid");
  return value;
}

async function manager(ctx: any, args: { authSubject?: string; communityId: any }) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
  const { community } = await requireCommunityManager({ ctx, communityId: args.communityId, userId });
  return { userId, community };
}

async function appsOf(ctx: QueryCtx, communityId: Id<"communities">) {
  return ctx.db.query("connectedApps").withIndex("by_community_active", q =>
    q.eq("communityId", communityId).eq("revokedAt", undefined)).take(APPS_MAX);
}

function appView(row: Doc<"connectedApps">) {
  return {
    app_id: row.appId, name: row.name, webhook_url: row.webhookUrl ?? null, app_url: row.appUrl ?? null,
    redirect_urls: Array.isArray(row.redirectUrls) ? row.redirectUrls : [],
    client_kind: row.clientKind ?? "confidential", allowed_origins: row.allowedOrigins ?? [],
    secret_hint: row.secretHint, created_at: new Date(row.createdAt).toISOString(),
  };
}

// Check the same active public origin and callback the Mac discovers. A
// display name is never evidence that a client belongs to the desktop flow.
function desktopRegistration(apps: Doc<"connectedApps">[]) {
  const matches = apps.filter(app => allowsBrowserOrigin(app, DESKTOP_ORIGIN));
  if (!matches.length) return apps.length >= APPS_MAX ? { status: "full" as const } : { status: "available" as const };
  const [app] = matches;
  if (matches.length !== 1 || app.allowedOrigins?.length !== 1 || !app.redirectUrls?.includes(DESKTOP_CALLBACK)) {
    return { status: "conflict" as const, name: app.name };
  }
  return { status: "enabled" as const, appId: app.appId };
}

export const listConnectedApps = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const { community } = await manager(ctx, args);
    const apps = await appsOf(ctx, args.communityId);
    const desktop = desktopRegistration(apps);
    const admission = apps.length ? await publicAdmission(ctx, community) : null;
    return {
      apps: apps.map(appView), checkout_plans: admission?.plans ?? [],
      desktop: desktop.status === "enabled" ? { ...desktop, communityUrl: admission!.join_url } : desktop,
    };
  },
});

function sanitizeWebhookUrl(raw: string | undefined | null): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export const listConnectedAppsForTrustedManagerInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    return {
      apps: (await appsOf(ctx, args.communityId)).map((row) => ({
        ...appView(row),
        webhook_url: sanitizeWebhookUrl(row.webhookUrl),
      })),
    };
  },
});

async function insertServerApp(ctx: MutationCtx, fields: Pick<Doc<"connectedApps">,
  "communityId" | "name" | "createdByUserId" | "appUrl" | "secretHash" | "secretHint" |
  "redirectUrls" | "signingSecret" | "webhookUrl">) {
  if ((await appsOf(ctx, fields.communityId)).length >= APPS_MAX) throw new Error("connected_apps_full");
  const appId = `app_${randomToken(10)}`;
  const now = Date.now();
  await ctx.db.insert("connectedApps", {
    ...fields, appId, memberCursorKey: crypto.randomUUID(), createdAt: now, updatedAt: now,
  });
  return appId;
}

// Manual registration. The secret and signing secret are returned this once.
export const registerConnectedApp = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    name: v.string(),
    webhookUrl: v.optional(v.string()),
    appUrl: v.optional(v.string()),
    redirectUrls: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const { userId } = await manager(ctx, args);
    const appUrl = normalizeAppUrl(args.appUrl);
    const redirectUrls = normalizeRedirectUrls(args.redirectUrls);
    const name = args.name.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
    if (!name) throw new Error("connected_app_name_required");
    const webhookUrl = normalizeWebhookUrl(args.webhookUrl);
    const secret = newAppSecret();
    const signingSecret = newSigningSecret();
    const appId = await insertServerApp(ctx, {
      communityId: args.communityId, name, secretHash: await sha256Hex(secret), secretHint: secret.slice(-4),
      signingSecret, ...(webhookUrl ? { webhookUrl } : {}), ...(appUrl ? { appUrl } : {}),
      ...(redirectUrls?.length ? { redirectUrls } : {}),
      createdByUserId: userId,
    });
    return { app_id: appId, secret, webhook_signing_secret: signingSecret };
  },
});

// A public client belongs to one exact origin. This keeps its pairwise ids,
// redirect list and sessions isolated even from the same builder's other sites.
function publicRedirects(origin: string, paths = ["/"]) {
  if (!redirectUrlIsAllowed(origin) || new URL(origin).origin !== origin || origin.includes("*") ||
      (origin.startsWith("http:") && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin))) {
    throw new Error("connected_app_origin_invalid");
  }
  if (!paths.length || paths.length > REDIRECT_URLS_MAX) throw new Error("connected_app_redirect_paths_invalid");
  const urls = paths.map(path => {
    if (!path.startsWith("/") || path.startsWith("//") || /[\\?#\u0000-\u001f\u007f]/.test(path) ||
        path.trim() !== path || new URL(origin + path).pathname.startsWith("//")) {
      throw new Error("connected_app_redirect_paths_invalid");
    }
    return origin + path;
  });
  return normalizeRedirectUrls(urls)!;
}

async function insertPublicApp(ctx: MutationCtx, userId: Id<"users">, communityId: Id<"communities">,
  origin: string, redirectUrls: string[], name: string, officialMac = false) {
  const appId = `app_${randomToken(10)}`;
  const now = Date.now();
  await ctx.db.insert("connectedApps", {
    appId, communityId, name, clientKind: "public", allowedOrigins: [origin], redirectUrls,
    ...(officialMac ? { officialMac: true as const } : {}),
    memberCursorKey: crypto.randomUUID(),
    secretHint: "", createdByUserId: userId, createdAt: now, updatedAt: now,
  });
  return appId;
}

// Unlike a browser app update, enabling the Mac must never rename another
// integration or merge callbacks, even if another manager just registered it.
export const enableDesktopAccess = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const { userId } = await manager(ctx, args);
    const desktop = desktopRegistration(await appsOf(ctx, args.communityId));
    if (desktop.status !== "available") return desktop;
    const appId = await insertPublicApp(ctx, userId, args.communityId, DESKTOP_ORIGIN, [DESKTOP_CALLBACK], "PolyNet for Mac", true);
    return { status: "enabled" as const, appId };
  },
});

// Operator-only upgrade for a verified pre-marker registration. Existing
// codes and sessions retain their original, app-isolated semantics.
export const markExistingMacInternal = internalMutation({
  args: { appId: v.string(), slug: v.string() },
  handler: async (ctx, { appId, slug }) => {
    const community = await communityAtAddress(ctx, slug);
    if (!community || community.slug !== slug) throw new Error("community_not_found");
    const apps = await appsOf(ctx, community._id);
    const desktop = desktopRegistration(apps);
    const app = apps.find(row => row.appId === appId);
    if (!app || desktop.status !== "enabled" || desktop.appId !== appId || app.name !== "PolyNet for Mac" ||
        app.redirectUrls?.length !== 1 || app.appUrl || app.webhookUrl) throw new Error("desktop_registration_mismatch");
    if (!app.officialMac) await ctx.db.patch(app._id, { officialMac: true, updatedAt: Date.now() });
    return { appId, slug };
  },
});

async function upsertPublicApp(ctx: MutationCtx, userId: Id<"users">, communityId: Id<"communities">,
  origin: string, redirects: string[], name?: string) {
  const { community } = await requireCommunityManager({ ctx, communityId, userId });
  const apps = await appsOf(ctx, communityId);
  const existing = apps.find(app => allowsBrowserOrigin(app, origin));
  if (existing?.officialMac) throw new Error("connected_app_origin_reserved");
  if (!existing && apps.length >= APPS_MAX) throw new Error("connected_apps_full");
  const appName = (name ?? existing?.name ?? community.name).replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  if (!appName) throw new Error("connected_app_name_required");
  const redirectUrls = normalizeRedirectUrls([...(existing?.redirectUrls ?? []), ...redirects])!;
  // Only a manager setting the member-facing app address should place it in navigation.
  const appId = existing?.appId ?? await insertPublicApp(ctx, userId, communityId, origin, redirectUrls, appName);
  if (existing && (existing.name !== appName || existing.redirectUrls?.length !== redirectUrls.length)) {
    await ctx.db.patch(existing._id, { name: appName, redirectUrls, updatedAt: Date.now() });
  }
  return { client_id: appId, name: appName, client_kind: "public" as const,
    allowed_origins: [origin], redirect_urls: redirectUrls };
}

export const registerPublicConnectedApp = mutation({
  args: {
    authSubject: v.optional(v.string()), communityId: v.id("communities"), name: v.optional(v.string()),
    origin: v.string(), redirectPaths: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    return upsertPublicApp(ctx, userId, args.communityId, args.origin, publicRedirects(args.origin, args.redirectPaths), args.name);
  },
});

function setupFor(ctx: QueryCtx, communityId: Id<"communities">, userId: Id<"users">) {
  return ctx.db.query("connectedAppSetups").withIndex("by_manager",
    q => q.eq("communityId", communityId).eq("userId", userId)).unique();
}

// Studio alone records the builder's choice to copy a setup prompt. A prompt
// is usable only by the same verified manager, once, for the same community.
export const beginAppSetup = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), requestId: v.string() },
  handler: async (ctx, args) => {
    const { userId } = await manager(ctx, args);
    await requireAccountSetupCompleteForUser(ctx, userId);
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(args.requestId))
      throw new Error("connected_app_setup_invalid");
    const previous = await setupFor(ctx, args.communityId, userId);
    const fields = { requestId: args.requestId, expiresAt: Date.now() + 60 * 60_000 };
    if (previous) await ctx.db.patch(previous._id, fields);
    else await ctx.db.insert("connectedAppSetups", { ...fields, communityId: args.communityId, userId });
    return null;
  },
});

const serverSetupArgs = {
  community: v.string(), origin: v.string(), name: v.optional(v.string()),
  setup_id: v.string(), secret_sha256: v.optional(v.string()), launch_path: v.optional(v.string()),
  redirect_paths: v.optional(v.array(v.string())),
};

// One implementation for an authenticated agent and Studio's fallback. No
// bearer key, buyer email, or webhook secret enters either registration path.
async function connectServerApp(ctx: MutationCtx, userId: Id<"users">, input: {
  community: string; origin: string; name?: string; setup_id: string;
  secret_sha256?: string; launch_path?: string; redirect_paths?: string[];
}) {
  const user = await ctx.db.get(userId);
  if (!user?.email?.trim() || !user.emailVerifiedAt) throw new Error("verified_email_required");
  await requireAccountSetupCompleteForUser(ctx, userId);
  const slug = normalizeSlug(input.community);
  const community = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
  if (!community || !communityIsActive(community)) throw new Error("community_not_found");
  const communityId = community._id;
  await requireCommunityManager({ ctx, communityId, userId });
  const origin = input.origin;
  const appUrl = normalizeAppUrl(publicRedirects(origin, [input.launch_path ?? "/"])[0])!;
  const name = (input.name ?? community.name).replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  const hash = input.secret_sha256;
  if (!name || !appUrl || /(?:psk_|whsec_)/i.test(name + appUrl)) throw new Error("connected_app_setup_invalid");
  if (hash !== undefined && !/^[a-f0-9]{64}$/.test(hash)) throw new Error("connected_app_fingerprint_invalid");
  const redirects = input.redirect_paths ? publicRedirects(origin, input.redirect_paths) : [];
  const apps = await appsOf(ctx, communityId);
  const matches = apps.filter(app => app.clientKind !== "public" && app.appUrl && new URL(app.appUrl).origin === origin);
  if (matches.length > 1 || (!matches.length && apps.some(app =>
    app.clientKind !== "public" && !app.appUrl && app.name === name))) throw new Error("connected_app_ambiguous");
  const existing = matches[0];
  const setup = await setupFor(ctx, communityId, userId);
  const approved = setup && setup.requestId === input.setup_id && setup.expiresAt > Date.now();
  // An identical retry may recover the original public result after a lost
  // response. Never update a key, URL, or callback on an existing app.
  if (!existing && !approved) throw new Error("connected_app_setup_required");
  if (existing && hash !== undefined && existing.secretHash !== hash)
    throw new Error("connected_app_already_connected");
  if (!existing && apps.length >= APPS_MAX) throw new Error("connected_apps_full");
  if (!existing && !hash) return { status: "needs_credential" as const, community: { slug }, origin };
  if (!existing && await ctx.db.query("connectedApps").withIndex("by_secretHash",
    q => q.eq("secretHash", hash!)).first()) throw new Error("connected_app_fingerprint_unavailable");
  const budget = await takeAccessBudgets(ctx, {
    userId, takes: [{ budget: "builder_change", scope: slug }],
    key: JSON.stringify(["polynet_connect_app", "confidential", origin, input.setup_id]),
  });
  if (!budget.ok) throw new ConvexError({ code: "rate_limited", retry_after_ms: budget.retryAfterMs });
  const appId = existing?.appId ?? await insertServerApp(ctx, {
    communityId, name, appUrl, createdByUserId: userId, secretHint: "", secretHash: hash!,
    ...(redirects.length ? { redirectUrls: redirects } : {}),
  });
  if (approved) await ctx.db.delete(setup._id);
  const base = publicAppOrigin();
  return {
    status: existing ? "existing" as const : "connected" as const,
    community: { slug }, api_origin: base,
    app: { client_kind: "confidential" as const, app_id: appId, name: existing?.name ?? name,
      app_url: existing?.appUrl ?? appUrl, redirect_urls: existing ? (existing.redirectUrls ?? []) : redirects },
    member_url: `${base}/c/${encodeURIComponent(slug)}?intent=member&app=${encodeURIComponent(appId)}`,
  };
}

export const connectServerAppInternal = internalMutation({
  args: { userId: v.id("users"), ...serverSetupArgs },
  handler: async (ctx, args) => {
    try {
      return await connectServerApp(ctx, args.userId, args);
    } catch (error) {
      if (error instanceof Error && /^(community_|connected_app|account_setup_|verified_email_)[a-z_]+$/.test(error.message))
        throw new ConvexError({ code: error.message });
      throw error;
    }
  },
});

export const finishAppSetup = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), ...serverSetupArgs },
  handler: async (ctx, args) => {
    const { userId } = await manager(ctx, args);
    const community = await ctx.db.get(args.communityId);
    if (community?.slug !== args.community) throw new Error("connected_app_setup_invalid");
    return connectServerApp(ctx, userId, args);
  },
});

export const connectPublicAppInternal = internalMutation({
  args: {
    userId: v.id("users"), community: v.string(), create_if_missing: v.optional(v.boolean()),
    setup_id: v.optional(v.string()),
    origin: v.string(), name: v.optional(v.string()), redirect_paths: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    try {
      const user = await ctx.db.get(args.userId);
      if (!user?.email?.trim() || !user.emailVerifiedAt) throw new Error("verified_email_required");
      const slug = normalizeSlug(args.community);
      const redirects = publicRedirects(args.origin, args.redirect_paths);
      const existing = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
      if (args.setup_id !== undefined && (!existing || args.create_if_missing))
        throw new Error("connected_app_setup_invalid");
      if (!existing && !args.create_if_missing) throw new Error("community_not_found");
      if (existing) await requireAccountSetupCompleteForUser(ctx, user._id);
      const community = existing ?? await createCommunityForOwner(ctx, user._id, { slug, name: args.name ?? slug });
      const budget = await takeAccessBudgets(ctx, {
        userId: user._id, takes: [{ budget: "builder_change", scope: slug }],
        key: JSON.stringify(["polynet_connect_app", args.origin, redirects, args.name]),
      });
      if (!budget.ok) throw new ConvexError({ code: "rate_limited", retry_after_ms: budget.retryAfterMs });
      if (args.setup_id !== undefined) {
        await requireCommunityManager({ ctx, communityId: community._id, userId: user._id });
        const setup = await setupFor(ctx, community._id, user._id);
        if (setup?.requestId === args.setup_id && setup.expiresAt > Date.now()) {
          await ctx.db.delete(setup._id);
        } else {
          const prior = (await appsOf(ctx, community._id)).find(row => allowsBrowserOrigin(row, args.origin));
          if (!prior || (args.name && prior.name !== args.name) || redirects.some(url => !prior.redirectUrls?.includes(url)))
            throw new Error("connected_app_setup_required");
        }
      }
      const app = await upsertPublicApp(ctx, user._id, community._id, args.origin, redirects, args.name);
      const webOrigin = publicAppOrigin();
      const apiOrigin = webOrigin;
      const options = { community: slug, apiOrigin, redirectUri: redirects[0], scopes: ["member:read"] };
      return {
        community: { slug, name: community.name, created: !existing }, app,
        api_origin: apiOrigin, web_origin: webOrigin,
        admission: await publicAdmission(ctx, community),
        install: APP_SDK_INSTALL,
        snippet: `import { connect } from "@polynet/app-sdk/browser";\nconst app = connect(${JSON.stringify(options)});\nconst state = await app.ready();`,
      };
    } catch (error) {
      // Throw through the mutation boundary so a failed registration rolls
      // back creation, scheduled work and budget debits together.
      if (error instanceof Error && /^(community_|connected_app|account_setup_|verified_email_)[a-z_]+$/.test(error.message)) {
        throw new ConvexError({ code: error.message });
      }
      throw error;
    }
  },
});

export const resolvePublicAppInternal = internalQuery({
  args: { origin: v.string(), slug: v.optional(v.string()), clientId: v.optional(v.string()), tokenHash: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { origin, slug, tokenHash } = args;
    if (slug !== undefined) {
      const community = await communityAtAddress(ctx, slug);
      if (!community || !communityIsActive(community)) return null;
      const app = (await appsOf(ctx, community._id)).find(app => allowsBrowserOrigin(app, origin));
      if (!app) return null;
      const webOrigin = publicAppOrigin();
      return {
        client_id: app.appId,
        community: { slug: community.slug, name: community.name },
        ...(community.slug !== slug && { requested_slug: slug }),
        web_origin: webOrigin,
        scopes: LIVE_CONNECTED_APP_MEMBER_SCOPES,
        ...(origin === DESKTOP_ORIGIN && app.redirectUrls?.includes(DESKTOP_CALLBACK) ? {
          desktop_posting: true, desktop_read_sync: true, desktop_members: true, desktop_media: true,
          ...(app.officialMac ? { desktop_guide: true } : {}),
        } : {}),
        redirect_urls: app.redirectUrls ?? [],
        admission: await publicAdmission(ctx, community),
      };
    }
    const session = tokenHash ? await ctx.db.query("connectedAppMemberSessions")
      .withIndex("by_tokenHash", q => q.eq("tokenHash", tokenHash)).unique() : null;
    if (session && session.clientKind !== "public") return null;
    const clientId = session?.appId ?? args.clientId;
    // Preflight carries no credentials. The array index is an exact match
    // because every registration owns exactly one origin.
    const candidates = clientId !== undefined
      ? ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", clientId))
      : ctx.db.query("connectedApps").withIndex("by_public_origin", q =>
          q.eq("clientKind", "public").eq("revokedAt", undefined).eq("allowedOrigins", [origin]));
    for await (const app of candidates) {
      if (!allowsBrowserOrigin(app, origin)) continue;
      const community = await ctx.db.get(app.communityId);
      if (community && communityIsActive(community)) return { appId: app.appId, communityId: app.communityId };
    }
    return null;
  },
});

async function ownApp(ctx: any, communityId: any, appId: string) {
  const row = await ctx.db.query("connectedApps").withIndex("by_appId", (q: any) => q.eq("appId", appId)).first();
  if (!row || row.revokedAt || String(row.communityId) !== String(communityId)) throw new Error("connected_app_not_found");
  return row;
}

export const updateConnectedApp = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    appId: v.string(),
    name: v.optional(v.string()),
    webhookUrl: v.optional(v.string()),
    appUrl: v.optional(v.string()),
    redirectUrls: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    await manager(ctx, args);
    const row = await ownApp(ctx, args.communityId, args.appId);
    if (row.clientKind === "public" && args.webhookUrl) throw new Error("connected_app_public_no_webhook");
    const patch: Record<string, unknown> = { updatedAt: Date.now() };
    if (args.name !== undefined) {
      const name = args.name.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
      if (!name) throw new Error("connected_app_name_required");
      patch.name = name;
    }
    if (args.webhookUrl !== undefined) patch.webhookUrl = normalizeWebhookUrl(args.webhookUrl);
    if (args.appUrl !== undefined) patch.appUrl = normalizeAppUrl(args.appUrl);
    if (args.redirectUrls !== undefined) {
      const urls = normalizeRedirectUrls(args.redirectUrls);
      if (row.clientKind === "public" && urls?.some(url => {
        const parsed = new URL(url);
        return !allowsBrowserOrigin(row, parsed.origin) || url.includes("?") || parsed.pathname.startsWith("//");
      })) throw new Error("connected_app_redirect_url_invalid");
      patch.redirectUrls = urls;
      // Re-adding a removed redirect must not resurrect existing credentials.
      if (row.redirectUrls?.some((url: string) => !urls?.includes(url))) {
        patch.memberSessionGeneration = (row.memberSessionGeneration ?? 0) + 1;
      }
    }
    // An agent setup has no webhook key until the builder elects to add one.
    const firstSigningKey = patch.webhookUrl && !row.signingSecret ? newSigningSecret() : null;
    if (firstSigningKey) patch.signingSecret = firstSigningKey;
    await ctx.db.patch(row._id, patch);
    return firstSigningKey ? { webhook_signing_secret: firstSigningKey } : null;
  },
});

// A new secret; the old one stops working at once. Returned this once.
export const rotateConnectedAppSecret = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), appId: v.string() },
  handler: async (ctx, args) => {
    await manager(ctx, args);
    const row = await ownApp(ctx, args.communityId, args.appId);
    if (row.clientKind === "public") throw new Error("connected_app_public_no_secret");
    const secret = newAppSecret();
    await ctx.db.patch(row._id, {
      secretHash: await sha256Hex(secret), secretHint: secret.slice(-4), updatedAt: Date.now(),
      memberSessionGeneration: (row.memberSessionGeneration ?? 0) + 1,
    });
    return { secret };
  },
});

// Disconnect: its secret stops working and nothing more is sent to it.
export const revokeConnectedApp = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), appId: v.string() },
  handler: async (ctx, args) => {
    await manager(ctx, args);
    const row = await ownApp(ctx, args.communityId, args.appId);
    await ctx.db.patch(row._id, { revokedAt: Date.now(), updatedAt: Date.now() });
    return null;
  },
});

// The community's apps, for its members: a name and where to open it. Never
// the app's id, secrets or webhook.
export const listCommunityAppLinks = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
    return { apps: (await appsOf(ctx, args.communityId)).filter((row: any) => row.appUrl).map((row: any) => ({ name: row.name, url: row.appUrl })) };
  },
});

// ---- The app's own calls (server to server, with its secret).

export async function resolveConnectedAppBySecret(ctx: QueryCtx, secretHash: string) {
  const row = await ctx.db.query("connectedApps").withIndex("by_secretHash", q => q.eq("secretHash", secretHash)).unique();
  if (!row || row.clientKind === "public" || row.revokedAt !== undefined) return null;
  const community = await ctx.db.get(row.communityId);
  if (!community || (community.lifecycleStatus && community.lifecycleStatus !== "active")) return null;
  return { appId: row.appId, communityId: row.communityId };
}

export const resolveConnectedAppBySecretInternal = internalQuery({
  args: { secretHash: v.string() },
  handler: (ctx, args) => resolveConnectedAppBySecret(ctx, args.secretHash),
});

export const connectedAppDoctorInternal = internalQuery({
  args: { appId: v.string(), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const [app, community, plans, delivered, failed, pending] = await Promise.all([
      ctx.db.query("connectedApps").withIndex("by_appId", (q: any) => q.eq("appId", args.appId)).unique(),
      ctx.db.get(args.communityId) as Promise<any>,
      listEffectiveCommunityPlans(ctx, args.communityId, { includeArchived: false }),
      ctx.db.query("connectedAppDeliveries").withIndex("by_app_status", (q: any) => q.eq("appId", args.appId).eq("status", "delivered")).order("desc").take(20),
      ctx.db.query("connectedAppDeliveries").withIndex("by_app_status", (q: any) => q.eq("appId", args.appId).eq("status", "failed")).order("desc").take(20),
      ctx.db.query("connectedAppDeliveries").withIndex("by_app_status", (q: any) => q.eq("appId", args.appId).eq("status", "pending")).order("desc").take(20),
    ]);
    if (!app || app.revokedAt !== undefined || String(app.communityId) !== String(args.communityId) || !community) {
      return null;
    }
    const latestDelivery = [...delivered, ...failed, ...pending]
      .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))[0] ?? null;

    return {
      ok: true,
      app_id: app.appId,
      name: app.name,
      client_kind: app.clientKind ?? "confidential",
      community: {
        slug: community.slug,
        name: community.name,
        entry_policy: resolveCommunityEntryPolicy(community),
      },
      app_url: app.appUrl ?? null,
      redirect_urls: Array.isArray(app.redirectUrls) ? app.redirectUrls : [],
      webhook: {
        configured: Boolean(app.webhookUrl),
        url: sanitizeWebhookUrl(app.webhookUrl),
        last_delivery_status: latestDelivery?.status ?? null,
        last_delivery_at: latestDelivery ? new Date(latestDelivery.updatedAt ?? latestDelivery.createdAt).toISOString() : null,
      },
      checkout: await describeCheckout(ctx, community, args.appId),
      plans: plans.map((plan) => ({
        key: plan.key,
        name: plan.name,
        grants: plan.grants,
        monthly_amount_base_units: plan.monthly_amount_base_units,
        currency: plan.currency,
      })),
      checked_at: new Date().toISOString(),
    };
  },
});

export const readConnectedAppWebhookTargetInternal = internalQuery({
  args: { appId: v.string(), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", (q: any) => q.eq("appId", args.appId)).unique();
    if (!app || app.revokedAt !== undefined || String(app.communityId) !== String(args.communityId)) {
      return null;
    }
    return {
      appId: app.appId,
      webhookUrl: app.webhookUrl ?? null,
      signingSecret: app.signingSecret ?? null,
    };
  },
});

export const sendConnectedAppDoctorTestEventInternal = internalAction({
  args: { appId: v.string(), communityId: v.id("communities") },
  handler: async (ctx, args): Promise<{
    ok: boolean;
    delivered: boolean;
    status: number | null;
    event_id: string | null;
    webhook_url: string | null;
    error?: string;
  }> => {
    const target = await ctx.runQuery(internal.connectedApps.readConnectedAppWebhookTargetInternal, args);
    if (!target || !target.webhookUrl || !target.signingSecret) {
      return {
        ok: false,
        delivered: false,
        status: null,
        event_id: null,
        webhook_url: null,
        error: "webhook_not_configured",
      };
    }
    const eventId = `evt_test_${crypto.randomUUID().replace(/-/g, "")}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "access.changed",
      data: { test: true },
      occurred_at: new Date(timestamp * 1000).toISOString(),
    });
    const signature = await signStandardWebhook(target.signingSecret, eventId, timestamp, body);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(target.webhookUrl, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
        },
        body,
      });
      return {
        ok: response.ok,
        delivered: response.ok,
        status: response.status,
        event_id: eventId,
        webhook_url: sanitizeWebhookUrl(target.webhookUrl),
        ...(!response.ok ? { error: `webhook_http_${response.status}` } : {}),
      };
    } catch {
      return {
        ok: false,
        delivered: false,
        status: null,
        event_id: eventId,
        webhook_url: sanitizeWebhookUrl(target.webhookUrl),
        error: "webhook_delivery_failed",
      };
    } finally {
      clearTimeout(timeout);
    }
  },
});

// What this person has in the app's community: only for a verified email,
// and the same "not allowed" for someone unknown as for a non-member, so the
// check never reveals who has an account.
export const accessForEmailInternal = internalQuery({
  args: { communityId: v.id("communities"), email: v.string(), checkoutAppId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    const userId = email ? await verifiedUserIdForEmail(ctx, email) : null;
    if (args.checkoutAppId) {
      // Only the app authenticated by the HTTP handler sees its own pairwise
      // identity. No Stripe identifiers, account existence or other app sales.
      const scope = { source: "polynet", app_id: args.checkoutAppId };
      const held = userId ? await heldTiers(ctx, args.communityId, userId, "polynet") : null;
      const tier = held?.tiers[0];
      if (!held?.subscription || !tier) return { ...scope, allowed: false, tier: null, grants: [] };
      const window = held.subscription.monthlyWindow;
      // One stable reference per app and paid cycle, across duplicate events, plan edits and reconnections.
      const funding = window && {
        start_ms: window.start,
        reference: await sha256Hex(JSON.stringify([args.checkoutAppId, window.account, window.subscription, window.start])),
      };
      return {
        ...scope, allowed: true, tier: { key: tier.key, name: tier.name }, grants: ["community", ...tier.grants],
        member_id: await pairwiseMemberId(args.checkoutAppId, userId),
        ...(funding ? { monthly_funding: funding } : {}),
        period_end_ms: held.subscription.periodEnd,
        access_until_ms: held.subscription.accessUntil,
        cancel_at_period_end: held.subscription.cancelAtPeriodEnd,
      };
    }
    if (!userId) return { allowed: false, tier: null, grants: [] as string[] };
    return await resolveMemberGrants(ctx, args.communityId, userId);
  },
});

// ---- Sign in with Polynet (OAuth 2.1 + PKCE S256, per connected app)

async function resolveActiveAppForOAuth(ctx: QueryCtx, clientId: string, rawRedirectUri: string) {
  const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", clientId)).unique();
  if (!app || app.revokedAt !== undefined) return { ok: false as const, error: "invalid_client" as const };
  const community = await ctx.db.get(app.communityId);
  if (!community || !communityIsActive(community)) return { ok: false as const, error: "invalid_client" as const };
  const registered: string[] = Array.isArray(app.redirectUrls) ? app.redirectUrls : [];
  let canonicalRedirect = "";
  try {
    canonicalRedirect = redirectUrlIsAllowed(rawRedirectUri) ? new URL(rawRedirectUri.trim()).toString() : "";
  } catch {
    canonicalRedirect = "";
  }
  if (!canonicalRedirect || !registered.includes(canonicalRedirect) ||
      (app.clientKind === "public" && (rawRedirectUri !== canonicalRedirect ||
        !allowsBrowserOrigin(app, new URL(canonicalRedirect).origin)))) {
    return { ok: false as const, error: "invalid_redirect_uri" as const };
  }
  return { ok: true as const, app, community, redirectUri: canonicalRedirect };
}

async function hasRememberedConnectedAppConsent(
  ctx: QueryCtx,
  app: Doc<"connectedApps">,
  community: Doc<"communities">,
  userId: Id<"users">,
  scopes: readonly string[],
  binding: {
    memberGeneration: number;
    communityLifecycleGeneration: number;
    membershipActivationSequence?: number;
  },
): Promise<boolean> {
  if (!scopes.length) return false;
  const prior = await ctx.db
    .query("connectedAppMemberSessions")
    .withIndex("by_app_user", (q: any) => q.eq("appId", app.appId).eq("userId", userId))
    .collect();
  const appKind = app.clientKind ?? "confidential";
  const appGen = app.memberSessionGeneration ?? 0;
  return prior.some(
    (row) =>
      row.desktopTokenIssuedAt === undefined && !row.desktopGuide &&
      String(row.communityId) === String(community._id) &&
      (row.clientKind ?? "confidential") === appKind &&
      row.appGeneration === appGen &&
      row.communityLifecycleGeneration === binding.communityLifecycleGeneration &&
      row.memberGeneration === binding.memberGeneration &&
      row.membershipActivationSequence === binding.membershipActivationSequence &&
      (row.revokedReason === undefined || row.revokedReason === "logout") &&
      scopes.every((scope) => row.scopes.includes(scope as any)),
  );
}

const desktopChoiceArgs = {
  desktopGuide: v.optional(v.boolean()),
  desktopPosting: v.optional(v.boolean()),
  desktopReadSync: v.optional(v.boolean()),
  desktopMembers: v.optional(v.boolean()),
  desktopMedia: v.optional(v.boolean()),
  desktopRenewal: v.optional(v.boolean()),
};
type DesktopChoices = { [K in keyof typeof desktopChoiceArgs]?: boolean };

// A choice the consent screen discloses, always tied to the seat behind it.
const desktopApproval = (args: DesktopChoices) =>
  !!(args.desktopPosting || args.desktopReadSync || args.desktopMembers || args.desktopMedia);

export const getConnectedAppAuthorizeContext = query({
  args: {
    ...desktopChoiceArgs,
    authSubject: v.optional(v.string()),
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    codeChallengeMethod: v.string(),
    scope: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    if (args.codeChallengeMethod !== "S256" || !isValidPkceChallenge(args.codeChallenge)) {
      return { ok: false as const, error: "invalid_pkce" as const };
    }
    const scopes = parseConnectedAppScopes(args.scope);
    if (!scopes) return { ok: false as const, error: "invalid_scope" as const };
    const resolved = await resolveActiveAppForOAuth(ctx, args.clientId.trim(), args.redirectUri);
    if (!resolved.ok) return resolved;
    const { app, community, redirectUri } = resolved;
    if (args.desktopGuide
      ? args.desktopRenewal || desktopApproval(args) || !allowsDesktopGuide(app, redirectUri, scopes)
      : (args.desktopRenewal || desktopApproval(args)) && !allowsDesktopGrant(app, redirectUri, scopes, args.desktopPosting)) {
      return { ok: false as const, error: "invalid_scope" as const };
    }
    if (app.clientKind === "public" && !scopes.length) return { ok: false as const, error: "invalid_scope" as const };
    const [user, profile, block, currentBinding, fallbackGrants, setup, existingMembership] = await Promise.all([
      ctx.db.get(userId),
      resolveUserProfileDisplayProjection(ctx, userId),
      getActiveCommunityBlock({ ctx, communityId: community._id, userId }),
      scopes.length ? connectedMemberBinding(ctx, community, userId) : Promise.resolve(null),
      scopes.length ? Promise.resolve(null) : resolveMemberGrants(ctx, community._id, userId),
      loadAccountSetupStatusForUserId(ctx, userId),
      getUniqueCommunityMembershipByPair({ ctx, communityId: community._id, userId }),
    ]);
    const access = scopes.length
      ? (currentBinding?.access ?? { allowed: false, tier: null, grants: [] })
      : (fallbackGrants ?? { allowed: false, tier: null, grants: [] });
    const email = typeof (user as any)?.email === "string" ? (user as any).email.trim().toLowerCase() : null;
    const emailVerified = Boolean(email && (user as any)?.emailVerifiedAt);
    const setupRequired = !setup.completed;
    const entryPolicy = resolveCommunityEntryPolicy(community as any);
    const canJoinInline =
      emailVerified &&
      !block &&
      !setupRequired &&
      !access.allowed &&
      entryPolicy === "open" &&
      !communityMembershipRequiresManagerReapproval(existingMembership);
    const alreadyApproved =
      !args.desktopGuide && !args.desktopRenewal && !desktopApproval(args) &&
      emailVerified &&
      !block &&
      !setupRequired &&
      Boolean(currentBinding && access.allowed) &&
      scopes.length > 0 &&
      (await hasRememberedConnectedAppConsent(ctx, app, community, userId, scopes, currentBinding!.binding));
    return {
      ok: true as const,
      redirect_uri: redirectUri,
      client_kind: app.clientKind ?? "confidential",
      session_ttl_seconds: memberSessionSeconds(app.clientKind),
      ...(args.desktopRenewal ? { desktop_ttl_seconds: DESKTOP_SIGN_IN_SECONDS } : {}),
      can_join_inline: canJoinInline,
      already_approved: alreadyApproved,
      ...(scopes.length ? { scopes } : {}),
      app: {
        app_id: app.appId as string,
        name: app.name as string,
        app_url: (app.appUrl as string | undefined) ?? null,
      },
      community: {
        slug: String(community.slug ?? ""),
        name: String(community.name ?? ""),
      },
      user: {
        email: emailVerified ? email : null,
        email_verified: emailVerified,
        display_name: profile?.display_name ?? (String((user as any)?.displayName ?? "").trim() || null),
        is_blocked: Boolean(block),
        setup_required: setupRequired,
      },
      access,
    };
  },
});

export const approveConnectedAppAuthorization = mutation({
  args: {
    ...desktopChoiceArgs,
    authSubject: v.optional(v.string()),
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    codeChallengeMethod: v.string(),
    scope: v.optional(v.string()),
    joinCommunity: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    if (args.codeChallengeMethod !== "S256" || !isValidPkceChallenge(args.codeChallenge)) {
      throw new Error("oauth_invalid_pkce");
    }
    const scopes = parseConnectedAppScopes(args.scope);
    if (!scopes) throw new Error("oauth_invalid_scope");
    const resolved = await resolveActiveAppForOAuth(ctx, args.clientId.trim(), args.redirectUri);
    if (!resolved.ok) throw new Error(`oauth_${resolved.error}`);
    const { app, community, redirectUri } = resolved;
    if (args.desktopGuide
      ? args.desktopRenewal || desktopApproval(args) || !allowsDesktopGuide(app, redirectUri, scopes)
      : (args.desktopRenewal || desktopApproval(args)) && !allowsDesktopGrant(app, redirectUri, scopes, args.desktopPosting)) {
      throw new Error("oauth_invalid_scope");
    }
    if (app.clientKind === "public" && !scopes.length) throw new Error("oauth_invalid_scope");
    const user: any = await ctx.db.get(userId);
    const email = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
    if (!email || !user?.emailVerifiedAt) throw new Error("oauth_verified_email_required");
    const setup = await loadAccountSetupStatusForUserId(ctx, userId);
    if (!setup.completed) throw new Error("oauth_account_setup_required");
    const block = await getActiveCommunityBlock({ ctx, communityId: community._id, userId });
    if (block) throw new Error("oauth_community_user_blocked");
    const nowMs = Date.now();
    let current = scopes.length ? await connectedMemberBinding(ctx, community, userId) : null;
    if (args.joinCommunity === true && !current) {
      if (resolveCommunityEntryPolicy(community as any) !== "open") {
        throw new Error("oauth_member_access_denied");
      }
      const joined = await joinPublicCommunityInternal({
        ctx,
        community: community as any,
        userId,
        nowMs,
      });
      if (joined.outcome !== "joined") {
        throw new Error("oauth_member_access_denied");
      }
      current = scopes.length ? await connectedMemberBinding(ctx, community, userId) : null;
    }
    if (scopes.length && !current) throw new Error("oauth_member_access_denied");
    if ((desktopApproval(args) || args.desktopGuide) && current && !validApprovalSeat(current.binding)) throw new Error("oauth_member_access_denied");

    const recentCodes = await ctx.db
      .query("connectedAppAuthCodes")
      .withIndex("by_user_createdAt", (q: any) => q.eq("userId", userId).gte("createdAt", nowMs - AUTH_CODE_RATE_WINDOW_MS))
      .take(AUTH_CODE_RATE_MAX);
    if (recentCodes.length >= AUTH_CODE_RATE_MAX) {
      throw new Error("oauth_rate_limited");
    }

    const code = newAuthCode();
    const seat = current && {
      membershipId: current.binding.membershipId,
      membershipActivationSequence: current.binding.membershipActivationSequence,
      ownerAtIssue: current.binding.ownerAtIssue,
    };
    const renewable = !!args.desktopRenewal;
    const media = args.desktopMedia ? { media: true } : {};
    const more = { ...(args.desktopMembers ? { members: true } : {}), ...media };
    await ctx.db.insert("connectedAppAuthCodes", {
      ...(args.desktopGuide && seat ? { desktopGuide: seat } : {}),
      ...(args.desktopPosting && seat ? { desktopPosting: {
          ...seat, renewable, ...(args.desktopReadSync ? { readSync: true } : {}), ...more,
        } }
        : args.desktopReadSync && seat ? { desktopReadSync: { ...seat, renewable, ...more } }
        : args.desktopMembers && seat ? { desktopMembers: { ...seat, renewable, ...media } }
        : args.desktopMedia && seat ? { desktopMedia: { ...seat, renewable } }
        : args.desktopRenewal && seat ? { desktopRenewal: seat } : {}),
      codeHash: await sha256Hex(code),
      appId: app.appId,
      communityId: community._id,
      userId,
      redirectUri,
      codeChallenge: args.codeChallenge,
      codeChallengeMethod: "S256",
      ...(current ? {
        scopes,
        appGeneration: app.memberSessionGeneration ?? 0,
        memberGeneration: current.binding.memberGeneration,
        communityLifecycleGeneration: current.binding.communityLifecycleGeneration,
      } : {}),
      expiresAt: nowMs + AUTH_CODE_TTL_MS,
      createdAt: nowMs,
    });
    return { code, redirect_uri: redirectUri };
  },
});

export const exchangeConnectedAppAuthCodeInternal = internalMutation({
  args: {
    appId: v.string(),
    communityId: v.id("communities"),
    codeHash: v.string(),
    redirectUri: v.string(),
    codeVerifier: v.string(),
    memberTokenHash: v.optional(v.string()),
    refreshTokenHash: v.optional(v.string()),
    appSecretHash: v.optional(v.string()),
    origin: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("connectedAppAuthCodes")
      .withIndex("by_codeHash", (q: any) => q.eq("codeHash", args.codeHash))
      .unique();
    if (!row) return { ok: false as const, error: "invalid_grant" as const };
    const nowMs = Date.now();
    let canonicalRedirect = "";
    try {
      canonicalRedirect = redirectUrlIsAllowed(args.redirectUri) ? new URL(args.redirectUri.trim()).toString() : "";
    } catch {
      canonicalRedirect = "";
    }
    if (
      row.usedAt !== undefined ||
      nowMs >= row.expiresAt ||
      row.appId !== args.appId ||
      String(row.communityId) !== String(args.communityId) ||
      !canonicalRedirect ||
      !constantTimeEqual(row.redirectUri, canonicalRedirect)
    ) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    if (!isValidPkceVerifier(args.codeVerifier)) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const computedChallenge = await pkceS256Challenge(args.codeVerifier);
    if (!constantTimeEqual(computedChallenge, row.codeChallenge)) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const app = await ctx.db
      .query("connectedApps")
      .withIndex("by_appId", (q: any) => q.eq("appId", row.appId))
      .unique();
    if (!app || app.revokedAt !== undefined || app.communityId !== row.communityId ||
        (app.clientKind === "public"
          ? (!row.scopes?.length || args.appSecretHash !== undefined || !args.origin ||
             args.redirectUri !== canonicalRedirect || !allowsBrowserOrigin(app, args.origin) ||
             new URL(canonicalRedirect).origin !== args.origin)
          : (args.origin !== undefined || !args.appSecretHash || app.secretHash !== args.appSecretHash))) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    // Only the matching client can consume this single-use code.
    await ctx.db.patch(row._id, { usedAt: nowMs });
    // Fail closed if the founder removed this callback URL after code issuance.
    const registeredRedirects = Array.isArray(app.redirectUrls) ? app.redirectUrls : [];
    if (!registeredRedirects.includes(row.redirectUri)) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const community: any = await ctx.db.get(row.communityId);
    if (!community || !communityIsActive(community)) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const block = await getActiveCommunityBlock({ ctx, communityId: row.communityId, userId: row.userId });
    if (block) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const user: any = await ctx.db.get(row.userId);
    const email = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
    if (!user || !email || !user.emailVerifiedAt) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const setup = await loadAccountSetupStatusForUserId(ctx, row.userId);
    if (!setup.completed) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const current = row.scopes?.length ? await connectedMemberBinding(ctx, community, row.userId) : null;
    if (row.scopes?.length && (
      !current || !parseConnectedAppScopes(row.scopes.join(" ")) ||
      !args.memberTokenHash || !/^[a-f0-9]{64}$/.test(args.memberTokenHash) ||
      row.appGeneration !== (app.memberSessionGeneration ?? 0) ||
      row.memberGeneration !== current.binding.memberGeneration ||
      row.communityLifecycleGeneration !== current.binding.communityLifecycleGeneration
    )) return { ok: false as const, error: "invalid_grant" as const };
    // Approval is the only point where a long-lived grant can be chosen.
    // A short code cannot be upgraded, or a previous seat used after rejoining.
    const approval = row.desktopPosting ?? row.desktopReadSync ?? row.desktopMembers ?? row.desktopMedia;
    const desktop = approval ?? row.desktopRenewal;
    const renewable = approval ? approval.renewable : !!row.desktopRenewal;
    const readSync = !!row.desktopReadSync || !!row.desktopPosting?.readSync;
    const members = !!(row.desktopMembers || row.desktopPosting?.members || row.desktopReadSync?.members);
    const media = !!(row.desktopMedia || row.desktopPosting?.media || row.desktopReadSync?.media || row.desktopMembers?.media);
    if (row.desktopGuide && (desktop || !current || !row.scopes || !validApprovalSeat(current.binding) ||
        !allowsDesktopGuide(app, row.redirectUri, row.scopes) ||
        row.desktopGuide.membershipId !== current.binding.membershipId ||
        row.desktopGuide.membershipActivationSequence !== current.binding.membershipActivationSequence ||
        row.desktopGuide.ownerAtIssue !== current.binding.ownerAtIssue)) return { ok: false as const, error: "invalid_grant" as const };
    if (desktop && (!current || !row.scopes || !allowsDesktopGrant(app, row.redirectUri, row.scopes, !!row.desktopPosting) ||
        [row.desktopPosting, row.desktopReadSync, row.desktopMembers, row.desktopMedia, row.desktopRenewal].filter(Boolean).length !== 1 ||
        (approval && !validApprovalSeat(current.binding)) ||
        desktop.membershipId !== current.binding.membershipId ||
        desktop.membershipActivationSequence !== current.binding.membershipActivationSequence ||
        desktop.ownerAtIssue !== current.binding.ownerAtIssue ||
        (renewable && (!args.refreshTokenHash || !/^[a-f0-9]{64}$/.test(args.refreshTokenHash))))) {
      return { ok: false as const, error: "invalid_grant" as const };
    }
    const [profile, access, pairwiseUserId] = await Promise.all([
      resolveUserProfileDisplayProjection(ctx, row.userId),
      current?.access ?? resolveMemberGrants(ctx, row.communityId, row.userId),
      pairwiseMemberId(args.appId, row.userId),
    ]);
    const existingIdentity = await ctx.db
      .query("connectedAppUserIdentities")
      .withIndex("by_app_pairwiseUserId", (q: any) =>
        q.eq("appId", args.appId).eq("pairwiseUserId", pairwiseUserId),
      )
      .unique();
    if (existingIdentity) {
      if (
        String(existingIdentity.userId) !== String(row.userId) ||
        String(existingIdentity.communityId) !== String(row.communityId)
      ) {
        return { ok: false as const, error: "invalid_grant" as const };
      }
      await ctx.db.patch(existingIdentity._id, { updatedAt: nowMs });
    } else {
      await ctx.db.insert("connectedAppUserIdentities", {
        appId: args.appId,
        communityId: row.communityId,
        pairwiseUserId,
        userId: row.userId,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }
    const ttl = memberSessionSeconds(app.clientKind);
    const postingId = row.desktopPosting ? crypto.randomUUID() : null;
    const readSyncId = readSync ? crypto.randomUUID() : null;
    let approvalId: string | null = null;
    if (current && row.scopes && args.memberTokenHash) {
      const expiresAt = nowMs + (renewable ? DESKTOP_SIGN_IN_SECONDS : ttl) * 1000;
      const sessionId = await ctx.db.insert("connectedAppMemberSessions", {
        appId: row.appId, communityId: row.communityId, userId: row.userId, pairwiseUserId,
        clientKind: app.clientKind ?? "confidential", tokenHash: args.memberTokenHash, scopes: row.scopes, redirectUri: row.redirectUri,
        appGeneration: app.memberSessionGeneration ?? 0, ...current.binding,
        createdAt: nowMs, expiresAt, ...(desktop ? { desktopTokenIssuedAt: nowMs } : {}),
        ...(postingId ? { desktopPostingId: postingId } : {}),
        ...(readSyncId ? { desktopReadSyncId: readSyncId } : {}),
        ...(members ? { desktopMembers: true as const } : {}),
        ...(media ? { desktopMedia: true as const } : {}),
        ...(row.desktopGuide ? { desktopGuide: true as const } : {}),
      });
      approvalId = String(sessionId);
      if (renewable && args.refreshTokenHash) {
        await ctx.db.insert("connectedAppDesktopRefreshTokens", {
          sessionId, tokenHash: args.refreshTokenHash, expiresAt,
        });
      }
    }
    return {
      ok: true as const,
      ...(renewable ? { refresh_expires_in: DESKTOP_SIGN_IN_SECONDS } : {}),
      ...(postingId ? { posting_id: postingId } : {}),
      ...(readSyncId ? { read_sync_id: readSyncId } : {}),
      ...(approvalId && members ? { directory_id: approvalId } : {}),
      ...(approvalId && media ? { media_id: approvalId } : {}),
      ...(row.desktopGuide ? { desktop_guide: true as const } : {}),
      ...(approval || row.desktopGuide ? { community: { slug: community.slug } } : {}),
      ...(current && row.scopes ? { scope: row.scopes.join(" "), expires_in: ttl } : {}),
      user: {
        id: pairwiseUserId,
        ...(app.clientKind === "public" ? {} : { email, email_verified: true as const }),
        name: profile?.display_name ?? (String(user.displayName ?? "").trim() || null),
        avatar_url: profile?.avatar_url ?? null,
      },
      access,
    };
  },
});

export const rotateDesktopSessionInternal = internalMutation({
  args: {
    appId: v.string(), origin: v.string(), refreshHash: v.string(),
    nextRefreshHash: v.string(), memberTokenHash: v.string(),
  },
  handler: rotateDesktopSession,
});

export const listMyDesktopSignIns = query({
  args: { authSubject: v.optional(v.string()), cursor: v.optional(v.string()) },
  handler: listDesktopSignIns,
});

export const revokeMyDesktopSignIn = mutation({
  args: { authSubject: v.optional(v.string()), sessionId: v.id("connectedAppMemberSessions") },
  handler: revokeDesktopSignIn,
});

export const connectedAppMemberContentReadInternal = internalQuery({
  args: {
    ...memberCredentialArgs,
    path: v.string(),
    search: v.string(),
  },
  handler: connectedMemberContentRead,
});

export const connectedAppMemberContentInternal = internalMutation({
  args: {
    ...memberCredentialArgs, method: v.union(v.literal("GET"), v.literal("POST")),
    path: v.string(), search: v.string(), body: v.string(), key: v.string(), handoffHash: v.optional(v.string()),
  },
  handler: connectedMemberContent,
});

export const connectedAppMemberMeReadInternal = internalQuery({
  args: memberCredentialArgs,
  handler: connectedMemberMeRead,
});

export const connectedAppMemberMeInternal = internalMutation({
  args: memberCredentialArgs,
  handler: connectedMemberMe,
});

export const ensureConnectedAppCursorKeyInternal = internalMutation({
  args: { appDocId: v.id("connectedApps") },
  handler: async (ctx, args) => {
    const app = await ctx.db.get(args.appDocId);
    if (!app || app.memberCursorKey) return { ok: true };
    await ctx.db.patch(app._id, { memberCursorKey: crypto.randomUUID() });
    return { ok: true };
  },
});

export const revokeConnectedAppMemberSessionInternal = internalMutation({
  args: { appId: v.string(), appSecretHash: v.optional(v.string()), origin: v.optional(v.string()), tokenHash: v.string(),
    refresh: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", args.appId)).unique();
    if (!app || app.revokedAt !== undefined) return null;
    if (app.clientKind === "public") {
      if (args.appSecretHash !== undefined || !args.origin || !allowsBrowserOrigin(app, args.origin)) return null;
      const community = await ctx.db.get(app.communityId);
      if (!community || !communityIsActive(community)) return null;
    } else if (args.origin !== undefined || !args.appSecretHash || app.secretHash !== args.appSecretHash) return null;
    if (args.refresh && (app.clientKind !== "public" || args.origin !== DESKTOP_ORIGIN)) return null;
    const refresh = args.refresh ? await ctx.db.query("connectedAppDesktopRefreshTokens")
      .withIndex("by_tokenHash", q => q.eq("tokenHash", args.tokenHash)).unique() : null;
    const session = args.refresh ? (refresh ? await ctx.db.get(refresh.sessionId) : null)
      : await ctx.db.query("connectedAppMemberSessions")
        .withIndex("by_tokenHash", q => q.eq("tokenHash", args.tokenHash)).unique();
    const now = Date.now();
    if (session && session.appId === app.appId && session.communityId === app.communityId &&
        (session.clientKind ?? "confidential") === (app.clientKind ?? "confidential") &&
        session.revokedAt === undefined && session.expiresAt > now) {
      await ctx.db.patch(session._id, { revokedAt: now, revokedReason: "logout" });
    }
    return {};
  },
});

export const purgeExpiredConnectedAppMemberSessionsInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db.query("connectedAppMemberSessions")
      .withIndex("by_expiresAt", q => q.lte("expiresAt", now)).take(500);
    for (const session of expired) await ctx.db.delete(session._id);
    const refresh = await ctx.db.query("connectedAppDesktopRefreshTokens")
      .withIndex("by_expiresAt", q => q.lte("expiresAt", now)).take(500);
    for (const token of refresh) await ctx.db.delete(token._id);
    return expired.length;
  },
});

// ---- access.changed webhooks

export const getDeliveryInternal = internalQuery({
  args: { deliveryId: v.id("connectedAppDeliveries") },
  handler: async (ctx, args) => {
    const delivery = await ctx.db.get(args.deliveryId);
    if (!delivery || delivery.status !== "pending") return null;
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", (q: any) => q.eq("appId", delivery.appId)).first();
    if (!app || app.revokedAt || !app.webhookUrl || !app.signingSecret || app.clientKind === "public" || String(app.communityId) !== String(delivery.communityId)) {
      return { delivery, app: null };
    }
    return { delivery, app: { webhookUrl: app.webhookUrl as string, signingSecret: app.signingSecret as string } };
  },
});

export const recordDeliveryInternal = internalMutation({
  args: { deliveryId: v.id("connectedAppDeliveries"), ok: v.boolean(), lastError: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const delivery = await ctx.db.get(args.deliveryId);
    if (!delivery) return null;
    const nowMs = Date.now();
    const attempts = delivery.attempts + 1;
    if (args.ok) {
      await ctx.db.patch(delivery._id, { status: "delivered", attempts, updatedAt: nowMs, lastError: undefined });
      return null;
    }
    const delay = RETRY_DELAYS_MS[attempts - 1];
    if (delay === undefined) {
      await ctx.db.patch(delivery._id, { status: "failed", attempts, updatedAt: nowMs, lastError: args.lastError });
      return null;
    }
    await ctx.db.patch(delivery._id, { attempts, nextAttemptAt: nowMs + delay, updatedAt: nowMs, lastError: args.lastError });
    await ctx.scheduler.runAfter(delay, internal.connectedApps.deliverConnectedAppWebhookInternal, { deliveryId: delivery._id });
    return null;
  },
});

export const dropDeliveryInternal = internalMutation({
  args: { deliveryId: v.id("connectedAppDeliveries") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.deliveryId, { status: "failed", lastError: "app_disconnected", updatedAt: Date.now() });
    return null;
  },
});

// Standard Webhooks: webhook-id, webhook-timestamp and webhook-signature
// ("v1," + base64 HMAC-SHA256 of "id.timestamp.body" with the signing secret).
export async function signStandardWebhook(signingSecret: string, id: string, timestampSeconds: number, body: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(signingSecret.replace(/^whsec_/, "")), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestampSeconds}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

export const deliverConnectedAppWebhookInternal = internalAction({
  args: { deliveryId: v.id("connectedAppDeliveries") },
  handler: async (ctx, args): Promise<{ ok?: boolean; skipped?: boolean }> => {
    const found: { delivery: any; app: { webhookUrl: string; signingSecret: string } | null } | null =
      await ctx.runQuery(internal.connectedApps.getDeliveryInternal, { deliveryId: args.deliveryId });
    if (!found) return { skipped: true };
    if (!found.app) { await ctx.runMutation(internal.connectedApps.dropDeliveryInternal, { deliveryId: args.deliveryId }); return { skipped: true }; }
    const { delivery, app } = found;
    const body =
      typeof delivery.payloadJson === "string" && delivery.payloadJson.trim()
        ? delivery.payloadJson
        : JSON.stringify({
            type: delivery.type,
            data: { email: delivery.email },
            occurred_at: new Date(delivery.createdAt).toISOString(),
          });
    // A fresh timestamp and signature on every attempt; the id stays the same (the app's duplicate guard).
    const timestamp = Math.floor(Date.now() / 1000);
    let ok = false;
    let lastError: string | undefined;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
      const response = await fetch(app.webhookUrl, {
        method: "POST", redirect: "manual", signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "webhook-id": delivery.eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": await signStandardWebhook(app.signingSecret, delivery.eventId, timestamp, body),
        },
        body,
      });
      clearTimeout(timer);
      ok = response.status >= 200 && response.status < 300;
      if (!ok) lastError = `http_${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.name : "fetch_failed";
    }
    await ctx.runMutation(internal.connectedApps.recordDeliveryInternal, { deliveryId: args.deliveryId, ok, ...(lastError ? { lastError } : {}) });
    return { ok };
  },
});

// Daily bounded cleanup for expired Sign in with Polynet one-time auth codes.
export const pruneExpiredConnectedAppAuthCodesInternal = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const cutoffMs = nowMs - 60_000;
    const limit = Math.max(1, Math.min(500, Math.floor(args.limit ?? 200)));
    const expired = await ctx.db
      .query("connectedAppAuthCodes")
      .withIndex("by_expiresAt", (q: any) => q.lte("expiresAt", cutoffMs))
      .take(limit);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }
    const setups = await ctx.db.query("connectedAppSetups")
      .withIndex("by_expiry", q => q.lte("expiresAt", nowMs)).take(limit);
    for (const setup of setups) await ctx.db.delete(setup._id);
    return { deleted: expired.length };
  },
});
