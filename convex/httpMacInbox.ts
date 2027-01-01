// HTTP for the native Mac Inbox (macInbox.ts; docs/specs/mac-inbox-api-v1.md).
// Reached only through the web edge, which limits requests first. Only this
// file ever holds the actual credentials. Replies carry no CORS headers, and
// an error is a code alone: never input, an ID or message text.
import { DESKTOP_CALLBACK, DESKTOP_ORIGIN } from "../shared/connectedAppMemberScopes";
import { MAC_INBOX_CLIENT_ID, MAC_INBOX_ID, MAC_INBOX_MAX_BODY_CHARS, MAC_INBOX_PREFIX } from "../shared/macInbox";
import { internal } from "./_generated/api";
import type { ActionCtx } from "./_generated/server";
import { sha256Hex } from "./communityCheckoutBuyer";
import { hasVerifiedEdgeAttestation } from "./httpConnectedApps";

const STATUS = {
  invalid_request: 400, invalid_client: 400, invalid_grant: 400, unsupported_grant_type: 400, invalid_cursor: 400,
  message_too_long: 400,
  // 401 always means this sign-in or its account, never one conversation.
  token_required: 401, invalid_token: 401, expired: 401, revoked: 401, account_unavailable: 401,
  origin_denied: 403, send_denied: 403,
  // Never the Inbox sign-in itself: 403s about one person or one community's.
  start_not_allowed: 403, directory_unavailable: 403, message_not_allowed: 403,
  not_found: 404, conversation_not_found: 404, member_not_found: 404,
  idempotency_key_conflict: 409, approval_changed: 409,
  rate_limited: 429, too_early: 429,
  service_unavailable: 503,
} as const;
type Code = keyof typeof STATUS;
type Result = { error: Code; retryAfterMs?: number; scope?: "new_conversations" } | { error?: undefined; data: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function reply(status: number, payload: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...headers },
  });
}

function refuse(code: Code, retryAfterMs?: number, scope?: "new_conversations") {
  return reply(STATUS[code], { error: { code, ...(scope ? { scope } : {}) } },
    retryAfterMs === undefined ? {} : { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });
}

const answer = (result: Result, status = 200) =>
  result.error !== undefined ? refuse(result.error, result.retryAfterMs, result.scope) : reply(status, result.data);

const opaque = (prefix: string) => prefix + Array.from(crypto.getRandomValues(new Uint8Array(32)),
  byte => byte.toString(16).padStart(2, "0")).join("");

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  const raw = await req.text();
  if (raw.length > MAC_INBOX_MAX_BODY_CHARS) return null;
  try {
    const body = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

// Exactly these fields. Text with half of a surrogate pair cannot be stored.
function hasExactly(body: Record<string, unknown>, strings: string[], others: string[] = []) {
  return Object.keys(body).length === strings.length + others.length &&
    strings.every(key => typeof body[key] === "string" && !/\p{Surrogate}/u.test(body[key] as string)) && others.every(key => key in body);
}

// Every parameter at most once, and only known ones.
function readSearch(url: URL, allowed: string[]): URLSearchParams | null {
  const keys = Array.from(url.searchParams.keys());
  return new Set(keys).size === keys.length && keys.every(key => allowed.includes(key)) ? url.searchParams : null;
}

function wholeNumber(raw: string | null, min: number, max: number): number | null {
  const value = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

async function token(ctx: ActionCtx, req: Request) {
  const body = await readBody(req);
  if (!body) return refuse("invalid_request");
  if (body.client_id !== MAC_INBOX_CLIENT_ID) return refuse("invalid_client");
  const access = opaque("pinb_"), refresh = opaque("pirf_");
  const hashes = { accessHash: await sha256Hex(access), refreshHash: await sha256Hex(refresh) };
  let result;
  if (body.grant_type === "authorization_code") {
    if (!hasExactly(body, ["grant_type", "client_id", "redirect_uri", "code", "code_verifier"])) return refuse("invalid_request");
    if (body.redirect_uri !== DESKTOP_CALLBACK || !/^pinc_[a-f0-9]{64}$/.test(body.code as string)) return refuse("invalid_grant");
    result = await ctx.runMutation(internal.macInbox.exchangeMacInboxCodeInternal, {
      ...hashes, codeHash: await sha256Hex(body.code as string), codeVerifier: body.code_verifier as string,
    });
  } else if (body.grant_type === "refresh_token") {
    if (!hasExactly(body, ["grant_type", "client_id", "refresh_token"])) return refuse("invalid_request");
    if (!/^pirf_[a-f0-9]{64}$/.test(body.refresh_token as string)) return refuse("invalid_grant");
    result = await ctx.runMutation(internal.macInbox.rotateMacInboxInternal, {
      ...hashes, previousHash: await sha256Hex(body.refresh_token as string),
    });
  } else return refuse("unsupported_grant_type");
  if ("error" in result) return refuse(result.error, "retryAfterMs" in result ? result.retryAfterMs : undefined);
  return reply(200, {
    token_type: "PolynetInbox", scope: "inbox", access_token: access, expires_in: result.expires_in,
    user: result.user, approval_id: result.approval_id,
    ...(result.can_start ? { can_start: true } : {}),
    ...(result.refresh_expires_in !== undefined ? { refresh_token: refresh, refresh_expires_in: result.refresh_expires_in } : {}),
  });
}

async function revoke(ctx: ActionCtx, req: Request) {
  const body = await readBody(req);
  if (!body || !hasExactly(body, ["client_id", "token"]) || !/^(?:pinb|pirf)_[a-f0-9]{64}$/.test(body.token as string)) {
    return refuse("invalid_request");
  }
  if (body.client_id !== MAC_INBOX_CLIENT_ID) return refuse("invalid_client");
  await ctx.runMutation(internal.macInbox.revokeMacInboxTokenInternal, { tokenHash: await sha256Hex(body.token as string) });
  return reply(200, { ok: true });
}

async function route(ctx: ActionCtx, req: Request): Promise<Response> {
  if (!hasVerifiedEdgeAttestation(req)) return refuse("service_unavailable");
  if (req.headers.get("origin") !== DESKTOP_ORIGIN) return refuse("origin_denied");
  const url = new URL(req.url);
  const post = req.method === "POST";
  const [first, id, action, ...rest] = url.pathname.slice(MAC_INBOX_PREFIX.length).split("/");
  const isAccount = post && id === undefined;
  if (post && url.search) return refuse("invalid_request");
  if (isAccount && first === "token") return token(ctx, req);
  if (isAccount && first === "revoke") return revoke(ctx, req);

  const isMatch = isAccount && first === "match";
  const isContact = isAccount && (first === "contact" || first === "start");
  const isList = !post && first === "conversations" && id === undefined;
  const isConversation = first === "conversations" && MAC_INBOX_ID.test(id ?? "") && rest.length === 0 &&
    (post ? action === "read" || action === "reply" : action === "messages");
  if (!isMatch && !isContact && !isList && !isConversation) return refuse("not_found");

  const bearer = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return refuse("token_required");
  if (!/^pinb_[a-f0-9]{64}$/.test(bearer)) return refuse("invalid_token");
  const tokenHash = await sha256Hex(bearer);

  if (isList) {
    const search = readSearch(url, ["limit", "cursor"]);
    const limit = wholeNumber(search?.get("limit") ?? "40", 1, 50);
    const cursor = search?.get("cursor") ?? null;
    if (!search || limit === null || cursor === "" || (cursor?.length ?? 0) > 4096) return refuse("invalid_request");
    return answer(await ctx.runQuery(internal.macInbox.listMacInboxConversationsInternal, { tokenHash, limit, cursor }));
  }
  if (!post) {
    const search = readSearch(url, ["limit", "before_seq", "after_seq"]);
    const limit = wholeNumber(search?.get("limit") ?? "50", 1, 100);
    if (!search || limit === null || (search.has("before_seq") && search.has("after_seq"))) return refuse("invalid_request");
    const range: { beforeSeq?: number; afterSeq?: number } = {};
    for (const [name, key] of [["before_seq", "beforeSeq"], ["after_seq", "afterSeq"]] as const) {
      if (!search.has(name)) continue;
      const seq = wholeNumber(search.get(name), 0, Number.MAX_SAFE_INTEGER);
      if (seq === null) return refuse("invalid_request");
      range[key] = seq;
    }
    return answer(await ctx.runQuery(internal.macInbox.listMacInboxMessagesInternal, { tokenHash, conversationId: id, limit, ...range }));
  }

  const key = req.headers.get("idempotency-key") ?? "";
  const body = await readBody(req);
  if (!body || !MAC_INBOX_ID.test(key)) return refuse("invalid_request");
  if (isMatch) {
    if (!hasExactly(body, ["client_id", "user_id"]) || !MAC_INBOX_ID.test(body.client_id as string) ||
        !MAC_INBOX_ID.test(body.user_id as string)) return refuse("invalid_request");
    return answer(await ctx.runQuery(internal.macInbox.matchMacInboxIdentityInternal, {
      tokenHash, clientId: body.client_id as string, pairwiseUserId: body.user_id as string,
    }));
  }
  if (isContact) {
    const start = first === "start";
    if (!hasExactly(body, ["directory_id", "member_id", "user_id", ...(start ? ["text", "approval_id", "client_message_id"] : [])]) ||
        !MAC_INBOX_ID.test(body.directory_id as string) || !MAC_INBOX_ID.test(body.member_id as string) ||
        !/^pusr_[a-f0-9]{32}$/.test(body.user_id as string) || !UUID.test(key)) return refuse("invalid_request");
    const contact = {
      tokenHash, directoryId: body.directory_id as string, memberId: body.member_id as string, pairwiseUserId: body.user_id as string,
    };
    if (!start) return answer(await ctx.runQuery(internal.macInbox.contactFromMacInboxInternal, contact));
    if (!UUID.test(body.approval_id as string) || key !== body.client_message_id) return refuse("invalid_request");
    return answer(await ctx.runMutation(internal.macInbox.startFromMacInboxInternal, {
      ...contact, text: body.text as string, approvalId: body.approval_id as string, clientMessageId: key,
    }), 201);
  }
  if (action === "read") {
    const throughSeq = body.through_seq;
    if (!hasExactly(body, [], ["through_seq"]) || !Number.isSafeInteger(throughSeq) || (throughSeq as number) < 0) {
      return refuse("invalid_request");
    }
    return answer(await ctx.runMutation(internal.macInbox.markMacInboxReadInternal, {
      tokenHash, conversationId: id, throughSeq: throughSeq as number,
    }));
  }
  if (!hasExactly(body, ["text", "approval_id", "client_message_id"]) || !UUID.test(body.approval_id as string) ||
      !UUID.test(body.client_message_id as string) || key !== body.client_message_id) return refuse("invalid_request");
  return answer(await ctx.runMutation(internal.macInbox.replyFromMacInboxInternal, {
    tokenHash, conversationId: id, text: body.text as string, approvalId: body.approval_id as string,
    clientMessageId: body.client_message_id as string,
  }), 201);
}

export function registerMacInboxRoutes(args: { http: any; httpAction: any }) {
  for (const method of ["GET", "POST"]) {
    args.http.route({
      pathPrefix: MAC_INBOX_PREFIX, method,
      // Never rethrown or logged here: an unexpected error may quote its input.
      handler: args.httpAction((ctx: ActionCtx, req: Request) => route(ctx, req).catch(() => refuse("service_unavailable"))),
    });
  }
}
