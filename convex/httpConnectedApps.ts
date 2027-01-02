// Server secrets and public PKCE sessions are separate credentials. Only
// explicitly registered browser origins receive CORS responses.
import { ConvexError } from "convex/values";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import { internal } from "./_generated/api";
import { DESKTOP_ORIGIN } from "../shared/connectedAppMemberScopes";
import { sha256Hex } from "./communityCheckoutBuyer";
import { inspectCheckout } from "./communityCheckoutApproval";
import { memberAttachmentRequest } from "./httpMemberAttachments";
import { normalizeCommunityAcquisitionAttribution } from "./distributionAttributionCore";

const publicConfigPath = "/apps/v1/public/config";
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

function opaqueToken(prefix: "pmem_" | "pch_" | "pdesk_") {
  return prefix + Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

const memberErrors = {
  invalid_surface_context: [400, "Check the app location and member-visible object."],
  guide_turn_not_found: [404, "Guide turn not found."],
  guide_plan_required: [403, "The community needs a funded Guide."],
  guide_unavailable: [503, "The Guide is unavailable."],
  guide_budget_exhausted: [429, "The Guide allowance is exhausted."],
  guide_thread_changed: [409, "The active conversation has changed."],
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
  read_sync_approval_changed: [403, "Turn on read sync again for this sign-in."],
  posting_approval_changed: [409, "Review the message and send it again under this sign-in."],
  edit_conflict: [409, "This was edited somewhere else. Load it again before you edit."],
  attachment_unavailable: [409, "Attach the file again."],
  idempotency_key_conflict: [409, "This key was already used for another request."],
  operation_in_progress: [409, "The operation is already in progress."],
  payload_too_large: [413, "Request body is too large."],
  unsupported_media_type: [415, "This content type isn't accepted here."],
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
  if (secret) {
    const token = req.headers.get("x-polynet-member-token");
    if (!token) return memberError("member_token_required");
    if (!/^pmem_[a-f0-9]{64}$/.test(token)) return memberError("member_session_invalid");
    return memberOperation(ctx, req, { appSecretHash: await sha256Hex(secret), memberTokenHash: await sha256Hex(token) });
  }
  const origin = req.headers.get("origin");
  const bearer = /^Bearer\s+(pmem_\S*)$/i.exec(req.headers.get("authorization") ?? "");
  if (!origin || !bearer) return memberError(req.headers.has("authorization") ? "app_secret_invalid" : "app_secret_required");
  const tokenHash = /^pmem_[a-f0-9]{64}$/.test(bearer[1]) ? await sha256Hex(bearer[1]) : undefined;
  const response = tokenHash
    ? await memberOperation(ctx, req, { origin, memberTokenHash: tokenHash })
    : memberError("member_session_invalid");
  // Success has already verified the origin inside the operation. Errors
  // may precede authentication, or follow expiry and cleanup of the token.
  if (response.ok || await ctx.runQuery(internal.connectedApps.resolvePublicAppInternal, { origin, tokenHash })) {
    return withOrigin(response, origin);
  }
  return response;
}

export function hasVerifiedEdgeAttestation(req: Request): boolean {
  const expected = process.env.ARX_AUTH_BRIDGE_SECRET?.trim() ?? "";
  const provided = req.headers.get("x-arx-auth-bridge-secret") ?? "";
  if (!expected || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  return diff === 0;
}

function withAppHeader(response: Response, appId: string | undefined, edgeAttested: boolean): Response {
  if (edgeAttested && appId) response.headers.set("X-Polynet-App-Id", appId);
  return response;
}

async function runQueryWithCursorHeal(ctx: any, run: () => Promise<any>) {
  const first = await run();
  if (first && typeof first === "object" && first.needsCursorKey && first.appDocId) {
    await ctx.runMutation(internal.connectedApps.ensureConnectedAppCursorKeyInternal, { appDocId: first.appDocId });
    return await run();
  }
  return first;
}

async function memberOperation(ctx: any, req: Request, credentials: { memberTokenHash: string; origin?: string; appSecretHash?: string }) {
  const url = new URL(req.url);
  const edgeAttested = hasVerifiedEdgeAttestation(req);
  const me = req.method === "GET" && url.pathname === CONNECTED_APP_MEMBER_ME_PATH;
  if (me && url.search) return memberError("invalid_request");
  const file = /^attachments(?:\/([^/]+))?$/.exec(url.pathname.slice(memberPrefix.length));
  if (file) {
    // Bytes pass only through the web edge, which limits requests first.
    if (!edgeAttested) return memberError("service_unavailable");
    if (url.search || (req.method === "POST") !== (file[1] === undefined)) return memberError("invalid_request");
    try {
      const result = await memberAttachmentRequest(ctx, req, credentials, file[1]);
      return result instanceof Response ? result : memberError(result.error as keyof typeof memberErrors, result.retryAfterMs);
    } catch (error) {
      return thrownMemberError(error);
    }
  }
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
    if (url.pathname.startsWith(memberPrefix + "guide/")) {
      if (req.method === "GET" && edgeAttested) {
        const includeStreamScope = req.headers.get("x-polynet-include-stream-scope") === "1";
        const result = await runQueryWithCursorHeal(ctx, () =>
          ctx.runQuery(internal.connectedAppMemberGuide.memberGuideReadInternal, {
            ...credentials,
            path: url.pathname.slice(memberPrefix.length),
            search: url.search,
            ...(includeStreamScope ? { includeStreamScope: true } : {}),
          }),
        );
        if (result.error) return memberError(result.error, result.retryAfterMs);
        const payload = includeStreamScope && result.streamScope
          ? { ...result.data, _stream_scope: result.streamScope }
          : result.data;
        return withAppHeader(json(200, payload), result.appId, edgeAttested);
      }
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
          else if (["guide_turn_active", "guide_budget_exhausted", "guide_plan_required", "rate_limited", "invalid_surface_context", "resource_not_found"].includes(ack.code)) failure = ack.code;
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
    if (req.method === "GET" && edgeAttested) {
      const result = me
        ? await ctx.runQuery(internal.connectedApps.connectedAppMemberMeReadInternal, credentials)
        : await runQueryWithCursorHeal(ctx, () =>
            ctx.runQuery(internal.connectedApps.connectedAppMemberContentReadInternal, {
              ...credentials, path: url.pathname.slice(memberPrefix.length), search: url.search,
            }),
          );
      if (result.error) return memberError(result.error, result.retryAfterMs, result);
      return withAppHeader(json(200, result.data), result.appId, edgeAttested);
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
    if (handoff) return withAppHeader(json(200, { ...result.data, join_url: result.data.join_url + "#handoff=" + handoff }), result.appId, edgeAttested);
    return withAppHeader(json(result.status ?? 200, result.data), result.appId, edgeAttested);
  } catch (error) {
    return thrownMemberError(error);
  }
}

function thrownMemberError(error: unknown) {
  const code = error instanceof ConvexError ? error.data : null;
  return memberError(code === "resource_not_found" || code === "invalid_request" || code === "participation_denied" ||
    code === "invalid_cursor" || code === "attachment_unavailable" ? code : "service_unavailable");
}

function withOrigin(response: Response, origin: string) {
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Vary", "Origin");
  return response;
}

async function preflight(ctx: any, req: Request) {
  const origin = req.headers.get("origin");
  if (!origin || !await ctx.runQuery(internal.connectedApps.resolvePublicAppInternal, { origin })) {
    return new Response(null, { status: 403 });
  }
  return withOrigin(new Response(null, { status: 204, headers: {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, Last-Event-ID, X-Polynet-Member-Token" +
      (origin === DESKTOP_ORIGIN ? ", X-Polynet-Posting-Id, X-Polynet-Channel-Id, X-Polynet-Root-Id, X-Polynet-File-Name" : ""),
    "Access-Control-Max-Age": "600",
  } }), origin);
}

async function publicConfig(ctx: any, req: Request) {
  const origin = req.headers.get("origin");
  const slug = new URL(req.url).searchParams.get("community");
  const config = origin && slug && await ctx.runQuery(internal.connectedApps.resolvePublicAppInternal, { origin, slug });
  if (!config || !origin) return json(404, { error: { code: "resource_not_found", message: "Not found." } });
  const response = withOrigin(json(200, config), origin);
  response.headers.set("Cache-Control", "public, max-age=60");
  return response;
}

// Only an absent Authorization header selects public OAuth. Never retry a
// malformed or invalid secret as a public client.
async function oauthRequest(ctx: any, req: Request, revoke: boolean) {
  const server = req.headers.has("authorization") ? await requireApp(ctx, req) : null;
  if (server instanceof Response) return server;
  const origin = server ? null : req.headers.get("origin");
  if (!server && !origin) return json(401, { error: "app_secret_required" });
  const raw = await req.text();
  const invalid = (status = 400) => server && revoke ? json(200, {}) : json(status, { error: "invalid_request" });
  if (raw.length > 4000) return invalid(413);
  const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  let body: Record<string, unknown>;
  if (server && !revoke && contentType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(raw);
    body = Object.fromEntries(["grant_type", "redirect_uri", "code", "code_verifier"].map(key => [key, params.get(key)]));
  } else {
    if (!server && contentType !== "application/json") return invalid();
    try { body = JSON.parse(raw); } catch { return invalid(); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
  }
  const app = server ?? (typeof body.client_id === "string" && body.client_id &&
    await ctx.runQuery(internal.connectedApps.resolvePublicAppInternal, { origin, clientId: body.client_id }));
  if (!app) return json(401, { error: "invalid_client" });
  const reply = (status: number, payload: unknown) => origin ? withOrigin(json(status, payload), origin) : json(status, payload);
  const auth = server ? { appSecretHash: app.appSecretHash } : { origin };
  if (revoke) {
    const refresh = origin === DESKTOP_ORIGIN && typeof body.token === "string" && /^pdesk_[a-f0-9]{64}$/.test(body.token);
    if (typeof body.token !== "string" || (!refresh && !/^pmem_[a-f0-9]{64}$/.test(body.token))) {
      return server ? json(200, {}) : reply(400, { error: "invalid_request" });
    }
    const result = await ctx.runMutation(internal.connectedApps.revokeConnectedAppMemberSessionInternal, {
      ...auth, appId: app.appId, tokenHash: await sha256Hex(body.token), ...(refresh ? { refresh: true } : {}),
    });
    return !server && !result ? json(401, { error: "invalid_client" }) : reply(200, {});
  }
  const field = (value: unknown) => typeof value === "string" ? (server ? value.trim() : value) : "";
  const grantType = field(body.grant_type);
  if (grantType === "refresh_token" && origin === DESKTOP_ORIGIN) {
    const previous = field(body.refresh_token);
    if (!/^pdesk_[a-f0-9]{64}$/.test(previous) ||
        Object.keys(body).some(key => !["grant_type", "refresh_token", "client_id"].includes(key))) {
      return reply(400, { error: "invalid_request" });
    }
    const member = opaqueToken("pmem_"), refresh = opaqueToken("pdesk_");
    const result = await ctx.runMutation(internal.connectedApps.rotateDesktopSessionInternal, {
      appId: app.appId, origin, refreshHash: await sha256Hex(previous),
      nextRefreshHash: await sha256Hex(refresh), memberTokenHash: await sha256Hex(member),
    });
    if (result.error === "too_early") {
      const response = reply(429, { error: "temporarily_unavailable" });
      response.headers.set("Retry-After", String(result.retryAfter));
      return response;
    }
    if (result.error) return reply(result.error === "access_denied" ? 403 : 400, { error: result.error });
    return reply(200, { ...result, member_token: member, token_type: "PolynetMember", refresh_token: refresh });
  }
  const code = field(body.code);
  const redirectUri = field(body.redirect_uri);
  const codeVerifier = field(body.code_verifier);
  if (grantType && grantType !== "authorization_code") return reply(400, { error: "unsupported_grant_type" });
  if (!grantType || !/^pcode_[a-f0-9]{48}$/.test(code) || !redirectUri || !codeVerifier) {
    return reply(400, { error: "invalid_request" });
  }
  const memberToken = opaqueToken("pmem_");
  const refreshToken = origin === DESKTOP_ORIGIN ? opaqueToken("pdesk_") : null;
  const exchanged = await ctx.runMutation(internal.connectedApps.exchangeConnectedAppAuthCodeInternal, {
    ...auth, appId: app.appId, communityId: app.communityId, codeHash: await sha256Hex(code),
    memberTokenHash: await sha256Hex(memberToken), redirectUri, codeVerifier,
    ...(refreshToken ? { refreshTokenHash: await sha256Hex(refreshToken) } : {}),
  });
  if (!exchanged.ok) return reply(400, { error: exchanged.error });
  return reply(200, {
    user: exchanged.user, access: exchanged.access,
    ...(exchanged.desktop_guide ? { desktop_guide: true } : {}),
    ...(exchanged.posting_id ? { posting_id: exchanged.posting_id } : {}),
    ...(exchanged.read_sync_id ? { read_sync_id: exchanged.read_sync_id } : {}),
    ...(exchanged.directory_id ? { directory_id: exchanged.directory_id } : {}),
    ...(exchanged.media_id ? { media_id: exchanged.media_id } : {}),
    ...(exchanged.community ? { community: exchanged.community } : {}),
    ...(exchanged.refresh_expires_in && refreshToken ? {
      refresh_token: refreshToken, refresh_expires_in: exchanged.refresh_expires_in,
    } : {}),
    ...(exchanged.scope ? {
      member_token: memberToken, token_type: "PolynetMember",
      expires_in: exchanged.expires_in, scope: exchanged.scope,
    } : {}),
  });
}

export function registerConnectedAppRoutes(args: { http: any; httpAction: any }) {
  // Verify the deployed credential against the expected public app ID without
  // looking up a person, simulating a sale or touching any membership.
  args.http.route({
    path: "/apps/v1/connection",
    method: "GET",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      return app instanceof Response ? app : json(200, { app_id: app.appId });
    }),
  });
  // Readiness diagnostic for confidential server apps: confirms key binding,
  // community slug/entry policy, active plans & grants, and webhook health
  // with zero PII and zero side effects.
  args.http.route({
    path: "/apps/v1/doctor",
    method: "GET",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const report = await ctx.runQuery(internal.connectedApps.connectedAppDoctorInternal, {
        appId: app.appId,
        communityId: app.communityId,
      });
      return report ? json(200, report) : json(404, { error: "connected_app_not_found" });
    }),
  });
  // Send a signed, zero-PII test `access.changed` webhook (`data.test: true`)
  // so developers and agents can verify their webhook receiver without buying.
  args.http.route({
    path: "/apps/v1/doctor/test-event",
    method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const result = await ctx.runAction(internal.connectedApps.sendConnectedAppDoctorTestEventInternal, {
        appId: app.appId,
        communityId: app.communityId,
      });
      if (result.error === "webhook_not_configured") {
        return json(400, result);
      }
      return json(200, result);
    }),
  });
  // What does this person (by verified email) have in the app's community?
  // { allowed, tier: { key, name } | null, grants: string[] }
  args.http.route({
    path: CONNECTED_APP_ACCESS_PATH,
    method: "GET",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const query = new URL(req.url).searchParams;
      const email = String(query.get("email") ?? "").trim().toLowerCase();
      const sources = query.getAll("source");
      if (sources.length && (sources.length !== 1 || sources[0] !== "polynet")) return json(400, { error: "access_source_invalid" });
      if (!email || email.length > 320 || !email.includes("@")) return json(400, { error: "email_required" });
      const access = await ctx.runQuery(internal.connectedApps.accessForEmailInternal, {
        communityId: app.communityId, email, ...(sources.length ? { checkoutAppId: app.appId } : {}),
      });
      return json(200, access);
    }),
  });

  args.http.route({
    path: "/apps/v1/checkout", method: "POST",
    handler: args.httpAction(async (ctx: any, req: Request) => {
      const app = await requireApp(ctx, req);
      if (app instanceof Response) return app;
      const raw = await req.text();
      if (raw.length > 2000) return json(413, { error: "payload_too_large" });
      let body;
      try { body = JSON.parse(raw); } catch { return json(400, { error: "invalid_request" }); }
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      const approve = body?.approve;
      const external = body?.external;
      if (external !== undefined && (approve !== undefined || !external ||
          Object.keys(body).some(k => !["email", "external"].includes(k)) ||
          Object.keys(external).some(k => !["tier", "grants", "pod"].includes(k)) ||
          typeof external.tier !== "string" || typeof external.pod !== "string" ||
          !Array.isArray(external.grants) || !external.grants.every((g: unknown) => typeof g === "string") ||
          !/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 320))
        return json(200, { app_id: app.appId, status: "unavailable" });
      if (!email.includes("@") || email.length > 320 || (approve !== undefined &&
          (!approve || typeof approve.tier !== "string" || !Number.isSafeInteger(approve.amount) ||
           typeof approve.currency !== "string" || !Number.isSafeInteger(approve.before) ||
           !Array.isArray(approve.grants) || !approve.grants.every((g: unknown) => typeof g === "string")))) {
        return json(400, { error: "invalid_request" });
      }
      const input = {
        communityId: app.communityId, appId: app.appId, secretHash: app.appSecretHash, email,
        ...(external && { external }),
        ...(approve && { approve: { tier: approve.tier, amount: approve.amount, currency: approve.currency, before: approve.before, grants: approve.grants } }),
      };
      let status = await ctx.runMutation(internal.communityCheckoutApproval.check, input);
      if (typeof status !== "string") {
        const current = await inspectCheckout(status).catch(() => null);
        status = current?.status === "expired"
          ? await ctx.runMutation(internal.communityCheckoutApproval.check, { ...input, expired: status })
          : current?.status === "open" && approve ? "resume" : "pending";
      }
      if (external && status === "clear") return json(200, { app_id: app.appId, status, external });
      return json(200, { app_id: app.appId, status: typeof status === "string" ? status : "pending" });
    }),
  });

  // A sale the app made through its own checkout (no fee), or its end:
  // Optional occurred_at_ms orders reports per app and email across delivery retries.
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
      const occurredAtMs = body.occurred_at_ms;
      if (occurredAtMs !== undefined && (!Number.isSafeInteger(occurredAtMs) || occurredAtMs < 0)) {
        return json(400, { error: "occurred_at_ms_invalid" });
      }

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
          appId: app.appId, appSecretHash: app.appSecretHash, communityId: app.communityId, email, active: body.active,
          ...(occurredAtMs !== undefined ? { occurredAtMs } : {}),
          ...(typeof body.tier === "string" && body.tier ? { tierKey: body.tier } : {}),
          ...(typeof body.external_ref === "string" && body.external_ref ? { externalRef: body.external_ref } : {}),
          ...(attribution ? { attribution } : {}),
          ...(revenue ? { revenue } : {}),
        });
        return json(200, result);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code.includes("app_scope_mismatch")) return json(403, { error: "app_scope_mismatch" });
        if (code.includes("app_secret_invalid")) return json(401, { error: "app_secret_invalid" });
        if (code.includes("occurred_at_ms_invalid")) return json(400, { error: "occurred_at_ms_invalid" });
        if (code.includes("community_tier_not_found")) return json(400, { error: "tier_not_found" });
        throw error;
      }
    }),
  });

  args.http.route({ path: publicConfigPath, method: "GET", handler: args.httpAction(publicConfig) });
  const options = args.httpAction(preflight);
  for (const path of [publicConfigPath, CONNECTED_APP_OAUTH_TOKEN_PATH, CONNECTED_APP_OAUTH_REVOKE_PATH]) {
    args.http.route({ path, method: "OPTIONS", handler: options });
  }
  args.http.route({ pathPrefix: memberPrefix, method: "OPTIONS", handler: options });
  for (const path of [CONNECTED_APP_OAUTH_TOKEN_PATH, CONNECTED_APP_OAUTH_REVOKE_PATH]) {
    args.http.route({ path, method: "POST", handler: args.httpAction((ctx: any, req: Request) =>
      oauthRequest(ctx, req, path === CONNECTED_APP_OAUTH_REVOKE_PATH)) });
  }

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
