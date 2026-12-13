// One door: the routes a builder's own app calls, server to server, with the
// secret Polynet gave it ("Authorization: Bearer psk_..."). No browser calls
// these: no CORS, and nothing here takes a Polynet session.
import { ConvexError } from "convex/values";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import { MEMBER_SESSION_SECONDS } from "./connectedAppMemberAccess";
import { internal } from "./_generated/api";
import { sha256Hex } from "./communityCheckoutBuyer";
import { normalizeCommunityAcquisitionAttribution } from "./distributionAttributionCore";

export const CONNECTED_APP_ACCESS_PATH = "/apps/v1/access";
export const CONNECTED_APP_SALES_PATH = "/apps/v1/sales";
export const CONNECTED_APP_OAUTH_TOKEN_PATH = "/apps/v1/oauth/token";
export const CONNECTED_APP_OAUTH_REVOKE_PATH = "/apps/v1/oauth/revoke";
export const CONNECTED_APP_MEMBER_ME_PATH = "/apps/v1/member/me";
export const CONNECTED_APP_MILESTONES_PATH = "/apps/v1/milestones";

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function appSecret(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  const match = /^bearer\s+(psk_[a-f0-9]{48})$/i.exec(header.trim());
  return match && /^psk_[a-f0-9]{48}$/.test(match[1]) ? match[1] : null;
}

async function requireApp(ctx: any, req: Request) {
  const secret = appSecret(req);
  if (!secret) return json(401, { error: "app_secret_required" });
  const appSecretHash = await sha256Hex(secret);
  const app = await ctx.runQuery(internal.connectedApps.resolveConnectedAppBySecretInternal, { secretHash: appSecretHash });
  return app ? { ...app, appSecretHash } : json(401, { error: "app_secret_invalid" });
}

function opaqueToken(prefix: "pmem_" | "pch_") {
  return prefix + Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

const memberErrors = {
  invalid_surface_context: [400, "Check the app location and member-visible object."],
  guide_turn_not_found: [404, "Guide turn not found."],
  guide_plan_required: [403, "The community needs a funded Guide."],
  guide_unavailable: [503, "The Guide is unavailable."],
  guide_budget_exhausted: [429, "The Guide allowance is exhausted."],
  guide_turn_active: [409, "Finish the active turn first."],
  approval_expired: [409, "The approval has expired."],
  approval_already_answered: [409, "This approval has already been answered."],
  pod_payment_required: [409, "Join this paid pod on Polynet."],
  call_room_unavailable: [409, "This room cannot be joined now."],
  invalid_request: [400, "Check the request parameters and body."],
  invalid_cursor: [400, "This page cursor is invalid."],
  invalid_idempotency_key: [400, "Provide a valid Idempotency-Key header."],
  resource_not_found: [404, "Resource not found."],
  participation_denied: [403, "Participation is unavailable here."],
  idempotency_key_conflict: [409, "This key was already used for another request."],
  operation_in_progress: [409, "The operation is already in progress."],
  payload_too_large: [413, "Request body is too large."],
  unsupported_media_type: [415, "Send a JSON request body."],
  app_secret_required: [401, "Provide the app secret."],
  app_secret_invalid: [401, "The app secret is invalid."],
  member_token_required: [401, "Provide a member token."],
  member_session_invalid: [401, "Sign in to the app again."],
  member_session_expired: [401, "The member session expired. Sign in again."],
  insufficient_scope: [403, "The member has not granted this permission."],
  member_access_denied: [403, "Community access is unavailable."],
  rate_limited: [429, "Try again shortly."],
  service_unavailable: [503, "The service is temporarily unavailable."],
} as const;

function memberError(code: keyof typeof memberErrors, retryAfterMs?: number,
  details?: { admission_url?: string; blocked_reason?: string }) {
  const [status, message] = memberErrors[code];
  const response = json(status, { error: {
    code, message, request_id: `req_${crypto.randomUUID()}`,
    ...(code === "pod_payment_required" ? { admission_url: details?.admission_url } : {}),
    ...(code === "call_room_unavailable" ? { blocked_reason: details?.blocked_reason } : {}),
    ...(retryAfterMs ? { retry_after_ms: retryAfterMs } : {}),
  } });
  if (retryAfterMs) response.headers.set("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
  return response;
}

const memberPrefix = "/apps/v1/member/";

async function memberRequest(ctx: any, req: Request) {
  const secret = appSecret(req);
  if (!secret) return memberError(req.headers.has("authorization") ? "app_secret_invalid" : "app_secret_required");
  const token = req.headers.get("x-polynet-member-token");
  if (!token) return memberError("member_token_required");
  if (!/^pmem_[a-f0-9]{64}$/.test(token)) return memberError("member_session_invalid");
  const url = new URL(req.url);
  const me = req.method === "GET" && url.pathname === CONNECTED_APP_MEMBER_ME_PATH;
  if (me && url.search) return memberError("invalid_request");
  const key = req.headers.get("idempotency-key") ?? "";
  let body = "";
  if (req.method === "POST") {
    if (!/^[\x20-\x7e]{1,128}$/.test(key)) return memberError("invalid_idempotency_key");
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return memberError("unsupported_media_type");
    }
    body = await req.text();
    if (body.length > 50_000) return memberError("payload_too_large");
  }
  try {
    const credentials = { appSecretHash: await sha256Hex(secret), memberTokenHash: await sha256Hex(token) };
    if (url.pathname.startsWith(memberPrefix + "guide/")) {
      const secret = process.env.ARX_AUTH_BRIDGE_SECRET?.trim();
      let origin = "";
      try { origin = readCanonicalPublicAppOrigin(); } catch { /* unavailable */ }
      const ticket = req.method === "POST" && secret && origin.startsWith("https:") ? crypto.randomUUID() : null;
      const ticketHash = ticket ? await sha256Hex(ticket) : undefined;
      const result = await ctx.runMutation(internal.connectedAppMemberGuide.memberGuideInternal, {
        ...credentials, method: req.method, path: url.pathname.slice(memberPrefix.length), search: url.search, key, body, ticketHash,
      });
      if (result.error) return memberError(result.error, result.retryAfterMs);
      if (result.dispatch && ticket && secret) {
        let failure: keyof typeof memberErrors | null = "guide_unavailable";
        try {
          const response = await fetch(origin + "/api/internal/guide/dispatch", { method: "POST", redirect: "error",
            headers: { "content-type": "application/json", "x-arx-auth-bridge-secret": secret, "x-polynet-guide-ticket": ticket },
            body: JSON.stringify(result.dispatch), signal: AbortSignal.timeout(15000) });
          const ack = await response.json();
          if (response.status === 202 && ack.ok === true && ack.run_id === result.dispatch.runId) failure = null;
          else if (["guide_budget_exhausted", "guide_plan_required", "rate_limited", "invalid_surface_context"].includes(ack.code)) failure = ack.code;
        } catch { /* ambiguous delivery is reconciled against the one-use ticket */ }
        if (failure) {
          const failed = await ctx.runMutation(internal.connectedAppMemberGuide.failGuideDispatchInternal,
            { runId: result.dispatch.runId, ticketHash, code: failure });
          // An approved post already committed. Report its actual result even if the follow-up fails.
          if (failed && !result.dispatch.questionId) return memberError(failure);
        }
      }
      return json(result.status ?? 200, result.data);
    }
    const handoff = req.method === "POST" && url.pathname.endsWith("/call_room_join") ? opaqueToken("pch_") : null;
    const result = me
      ? await ctx.runMutation(internal.connectedApps.connectedAppMemberMeInternal, credentials)
      : await ctx.runMutation(internal.connectedApps.connectedAppMemberContentInternal, {
          ...(handoff ? { handoffHash: await sha256Hex(handoff) } : {}),
          ...credentials, method: req.method, path: url.pathname.slice(memberPrefix.length), search: url.search, key, body,
        });
    if (result.error) return memberError(result.error, result.retryAfterMs, result);
    // Only the HTTP response ever contains the handoff fragment.
    if (handoff) return json(200, { ...result.data, join_url: result.data.join_url + "#handoff=" + handoff });
    return json(result.status ?? 200, result.data);
  } catch (error) {
    if (error instanceof ConvexError && (error.data === "resource_not_found" ||
        error.data === "invalid_request" || error.data === "participation_denied" || error.data === "invalid_cursor")) return memberError(error.data);
    return memberError("service_unavailable");
  }
}

export function registerConnectedAppRoutes(args: { http: any; httpAction: any }) {
  // What does this person (by verified email) have in the app's community?
  // { allowed, tier: { key, name } | null, grants: string[] }
  args.http.route({
    path: CONNECTED_APP_ACCESS_PATH,
    method: "GET",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const email = String(new URL(req.url).searchParams.get("email") ?? "").trim().toLowerCase();
      if (!email || email.length > 320 || !email.includes("@")) return json(400, { error: "email_required" });
      const access = await ctx.runQuery(internal.connectedApps.accessForEmailInternal, { communityId: app.communityId, email });
      return json(200, access);
    }),
  });

  // A sale the app made through its own checkout (no fee), or its end:
  // { email, active, tier?, external_ref?, attribution?, revenue? }. The latest report per email wins.
  args.http.route({
    path: CONNECTED_APP_SALES_PATH,
    method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const raw = await req.text();
      if (raw.length > 4_000) return json(413, { error: "payload_too_large" });
      let body: any = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!email || email.length > 320 || !email.includes("@") || typeof body?.active !== "boolean") return json(400, { error: "email_and_active_required" });

      // Optional acquisition & DE attribution (malformed optional fields are ignored so billing never breaks).
      let attribution: ReturnType<typeof normalizeCommunityAcquisitionAttribution> = null;
      try {
        const rawAttr =
          body?.attribution && typeof body.attribution === "object" && !Array.isArray(body.attribution)
            ? body.attribution
            : null;
        if (rawAttr) {
          attribution = normalizeCommunityAcquisitionAttribution({
            anonymousId: rawAttr.de_aid ?? rawAttr.anonymous_id ?? rawAttr.anonymousId,
            clickId: rawAttr.de_cid ?? rawAttr.click_id ?? rawAttr.clickId,
            utmSource: rawAttr.utm_source ?? rawAttr.utmSource,
            utmMedium: rawAttr.utm_medium ?? rawAttr.utmMedium,
            utmCampaign: rawAttr.utm_campaign ?? rawAttr.utmCampaign,
            utmContent: rawAttr.utm_content ?? rawAttr.utmContent,
            referrerHost: rawAttr.referrer_host ?? rawAttr.referrer ?? rawAttr.referrerHost,
            referralCode: rawAttr.referral_code ?? rawAttr.ref ?? rawAttr.referralCode,
          });
        }
      } catch {
        attribution = null;
      }

      // Optional founder-reported outside-app revenue for Analytics & Member Records (0% Polynet fee).
      let revenue:
        | {
            amountBaseUnits: number;
            currency: string;
            currencyDecimals?: number;
            billingInterval: "monthly" | "annual" | "one_time";
          }
        | undefined;
      try {
        const rawRev =
          body?.revenue && typeof body.revenue === "object" && !Array.isArray(body.revenue)
            ? body.revenue
            : null;
        if (rawRev) {
          const rawAmountVal = rawRev.amount_base_units ?? rawRev.amountBaseUnits;
          const rawCurrencyVal = rawRev.currency;
          const rawDecimalsVal = rawRev.currency_decimals ?? rawRev.currencyDecimals;
          const rawIntervalVal = rawRev.billing_interval ?? rawRev.billingInterval;
          const rawAmount = typeof rawAmountVal === "number" ? rawAmountVal : NaN;
          const rawCurrency = typeof rawCurrencyVal === "string" ? rawCurrencyVal.trim().toUpperCase() : "";
          const rawInterval =
            rawIntervalVal === undefined || rawIntervalVal === null
              ? "monthly"
              : typeof rawIntervalVal === "string"
                ? rawIntervalVal.trim().toLowerCase()
                : "";
          const billingInterval: "monthly" | "annual" | "one_time" | null =
            rawInterval === "monthly"
              ? "monthly"
              : rawInterval === "annual" || rawInterval === "yearly"
                ? "annual"
                : rawInterval === "one_time"
                  ? "one_time"
                  : null;
          if (
            Number.isSafeInteger(rawAmount) &&
            rawAmount >= 1 &&
            rawAmount <= 100_000_000 &&
            /^[A-Z]{3}$/.test(rawCurrency) &&
            billingInterval
          ) {
            const parsedDecimals =
              rawDecimalsVal === undefined || rawDecimalsVal === null
                ? undefined
                : typeof rawDecimalsVal === "number" &&
                    Number.isSafeInteger(rawDecimalsVal) &&
                    rawDecimalsVal >= 0 &&
                    rawDecimalsVal <= 4
                  ? rawDecimalsVal
                  : undefined;
            revenue = {
              amountBaseUnits: rawAmount,
              currency: rawCurrency,
              ...(parsedDecimals !== undefined ? { currencyDecimals: parsedDecimals } : {}),
              billingInterval,
            };
          }
        }
      } catch {
        revenue = undefined;
      }

      try {
        const result = await ctx.runMutation(internal.communityAppSales.recordAppSaleInternal, {
          appId: app.appId, communityId: app.communityId, email, active: body.active,
          ...(typeof body.tier === "string" && body.tier ? { tierKey: body.tier } : {}),
          ...(typeof body.external_ref === "string" && body.external_ref ? { externalRef: body.external_ref } : {}),
          ...(attribution ? { attribution } : {}),
          ...(revenue ? { revenue } : {}),
        });
        return json(200, result);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code.includes("community_tier_not_found")) return json(400, { error: "tier_not_found" });
        throw error;
      }
    }),
  });

  // Sign in with Polynet: exchange a one-time OAuth 2.1 + PKCE authorization
  // code for verified user identity + live server-evaluated community access.
  args.http.route({
    path: CONNECTED_APP_OAUTH_TOKEN_PATH,
    method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const raw = await req.text();
      if (raw.length > 4_000) return json(413, { error: "invalid_request" });
      const contentType = String(req.headers.get("content-type") ?? "").toLowerCase();
      let grantType = "";
      let code = "";
      let redirectUri = "";
      let codeVerifier = "";
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(raw);
        grantType = String(params.get("grant_type") ?? "").trim();
        code = String(params.get("code") ?? "").trim();
        redirectUri = String(params.get("redirect_uri") ?? "").trim();
        codeVerifier = String(params.get("code_verifier") ?? "").trim();
      } else {
        let body: any = null;
        try { body = JSON.parse(raw); } catch { body = null; }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json(400, { error: "invalid_request" });
        }
        grantType = typeof body.grant_type === "string" ? body.grant_type.trim() : "";
        code = typeof body.code === "string" ? body.code.trim() : "";
        redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri.trim() : "";
        codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";
      }
      if (!grantType) {
        return json(400, { error: "invalid_request" });
      }
      if (grantType !== "authorization_code") {
        return json(400, { error: "unsupported_grant_type" });
      }
      if (!/^pcode_[a-f0-9]{48}$/.test(code) || !redirectUri || !codeVerifier) {
        return json(400, { error: "invalid_request" });
      }
      // Only the hash enters Convex. A scope-less exchange discards this candidate.
      const memberToken = opaqueToken("pmem_");
      const exchanged = await ctx.runMutation(internal.connectedApps.exchangeConnectedAppAuthCodeInternal, {
        appId: app.appId,
        communityId: app.communityId,
        codeHash: await sha256Hex(code),
        appSecretHash: app.appSecretHash,
        memberTokenHash: await sha256Hex(memberToken),
        redirectUri,
        codeVerifier,
      });
      if (!exchanged.ok) {
        return json(400, { error: exchanged.error });
      }
      return json(200, {
        user: exchanged.user, access: exchanged.access,
        ...(exchanged.scope ? {
          member_token: memberToken, token_type: "PolynetMember",
          expires_in: MEMBER_SESSION_SECONDS, scope: exchanged.scope,
        } : {}),
      });
    }),
  });

  args.http.route({
    path: CONNECTED_APP_OAUTH_REVOKE_PATH,
    method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const raw = await req.text();
      if (raw.length > 4000) return json(200, {});
      let token: unknown;
      try { token = JSON.parse(raw)?.token; } catch { return json(200, {}); }
      if (typeof token === "string" && /^pmem_[a-f0-9]{64}$/.test(token)) {
        await ctx.runMutation(internal.connectedApps.revokeConnectedAppMemberSessionInternal, {
          appId: app.appId, appSecretHash: app.appSecretHash, tokenHash: await sha256Hex(token),
        });
      }
      return json(200, {});
    }),
  });

  for (const method of ["GET", "POST"]) {
    args.http.route({
      pathPrefix: memberPrefix,
      method,
      handler: args.httpAction(async (ctx: any, req: Request) => {
        const response = await memberRequest(ctx, req);
        response.headers.set("cache-control", "private, no-store");
        return response;
      }),
    });
  }

  // Report a member's product milestone, win, or daily active app ping onto
  // their Member Board card (source: "app") so automated onboarding and Chief
  // of Staff reflect real progress inside the founder's software.
  args.http.route({
    path: CONNECTED_APP_MILESTONES_PATH,
    method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const raw = await req.text();
      if (raw.length > 4_000) return json(413, { error: "invalid_request" });
      let body: any = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(400, { error: "invalid_request" });
      }
      const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const rawUserId = typeof body.user_id === "string" ? body.user_id.trim() : "";
      if (rawEmail && (rawEmail.length > 320 || !rawEmail.includes("@"))) {
        return json(400, { error: "invalid_email" });
      }
      if (rawUserId && !/^pusr_[a-f0-9]{32}$/.test(rawUserId)) {
        return json(400, { error: "invalid_user_id" });
      }
      if (!rawEmail && !rawUserId) {
        return json(400, { error: "email_or_user_id_required" });
      }
      const milestone = typeof body.milestone === "string" ? body.milestone.trim().slice(0, 64) : "";
      const label = typeof body.label === "string" ? body.label.trim().slice(0, 64) : "";
      const outcome = typeof body.outcome === "string" ? body.outcome.trim().slice(0, 180) : "";
      const done = typeof body.done === "boolean" ? body.done : undefined;
      const active =
        body.active === true ||
        (typeof body.kind === "string" && body.kind.trim().toLowerCase() === "active");
      const idempotencyKey =
        typeof body.idempotency_key === "string" ? body.idempotency_key.trim().slice(0, 128) : "";
      if (!milestone && !outcome && !active) {
        return json(400, { error: "milestone_outcome_or_active_required" });
      }
      const result = await ctx.runMutation(internal.communityMemberJourney.recordConnectedAppMilestoneInternal, {
        appId: app.appId,
        communityId: app.communityId,
        ...(rawEmail ? { email: rawEmail } : {}),
        ...(rawUserId ? { pairwiseUserId: rawUserId } : {}),
        ...(milestone ? { milestone } : {}),
        ...(label ? { label } : {}),
        ...(done !== undefined ? { done } : {}),
        ...(outcome ? { outcome } : {}),
        ...(active ? { active: true } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      return json(200, result);
    }),
  });
}
