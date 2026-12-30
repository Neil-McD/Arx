import type {
  AppConnectionInfo,
  AppDoctorReport,
  AppDoctorTestEventResult,
  AppSurfaceContext,
  ChannelListOptions,
  CheckoutCheck,
  ExternalCheckoutTerms,
  CourseProgressPage,
  EventListOptions,
  GuideAnswer,
  GuideApproval,
  GuideThread,
  GuideThreadOptions,
  GuideTurn,
  IdentityGrant,
  LessonProgressResult,
  ListOptions,
  MarkReadResult,
  MemberAccess,
  MemberChangesPage,
  MemberChannel,
  MemberCharacter,
  MemberCourse,
  MemberEventOccurrence,
  MemberGrant,
  MemberLesson,
  MemberLessonSummary,
  MemberMe,
  MemberPod,
  MemberReply,
  MemberRoomJoin,
  MemberRoomStatus,
  MemberScope,
  MemberThread,
  Page,
  PodJoinResult,
  PolynetPurchaseAccess,
  PolynetPurchaseResult,
  ReactionResult,
  ReportAppSaleInput,
  ReportAppSaleOutcome,
  ReportAppSaleResult,
  RequestOptions,
  WaitForTurnOptions,
  WriteOptions,
} from "./contracts.js";
import { parsePolynetError, PolynetError } from "./errors.js";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  revokeMemberToken,
} from "./oauth.js";
import {
  verifyPolynetWebhook,
  type VerifyPolynetWebhookInput,
  type VerifyPolynetWebhookResult,
} from "./webhooks.js";

export type AppConfig = {
  appId: string;
  appSecret: string;
  apiOrigin: string;
  webOrigin?: string;
  fetch?: typeof fetch;
};

export interface MemberClient {
  me(options?: RequestOptions): Promise<MemberMe>;
  changes: {
    list(options?: ListOptions): Promise<MemberChangesPage>;
  };
  characters: {
    list(options?: ListOptions): Promise<Page<MemberCharacter>>;
  };
  channels: {
    list(options?: ChannelListOptions): Promise<Page<MemberChannel>>;
    markRead(
      slug: string,
      input: { through_at_ms?: number },
      options: WriteOptions,
    ): Promise<MarkReadResult>;
  };
  threads: {
    list(channelSlug: string, options?: ListOptions): Promise<Page<MemberThread>>;
    get(threadId: string, options?: RequestOptions): Promise<MemberThread>;
    create(
      channelSlug: string,
      input: { text: string },
      options: WriteOptions,
    ): Promise<MemberThread>;
    replies(threadId: string, options?: ListOptions): Promise<Page<MemberReply>>;
    reply(
      threadId: string,
      input: { text: string },
      options: WriteOptions,
    ): Promise<MemberReply>;
  };
  reactions: {
    set(
      input: {
        target_type: "root" | "reply";
        target_id: string;
        emoji: string;
        on: boolean;
      },
      options: WriteOptions,
    ): Promise<ReactionResult>;
  };
  courses: {
    list(options?: ListOptions): Promise<Page<MemberCourse>>;
    get(courseId: string, options?: RequestOptions): Promise<MemberCourse>;
    lessons(courseId: string, options?: ListOptions): Promise<Page<MemberLessonSummary>>;
    progress(courseId: string, options?: ListOptions): Promise<CourseProgressPage>;
  };
  lessons: {
    get(lessonId: string, options?: RequestOptions): Promise<MemberLesson>;
    setDone(
      lessonId: string,
      input: { done: boolean },
      options: WriteOptions,
    ): Promise<LessonProgressResult>;
  };
  pods: {
    list(options?: ListOptions): Promise<Page<MemberPod>>;
    get(slug: string, options?: RequestOptions): Promise<MemberPod>;
    requestJoin(slug: string, options: WriteOptions): Promise<PodJoinResult>;
  };
  events: {
    list(options?: EventListOptions): Promise<Page<MemberEventOccurrence>>;
    get(
      eventId: string,
      input: { occurrenceStartsAt: string },
      options?: RequestOptions,
    ): Promise<MemberEventOccurrence>;
    callRoom(
      eventId: string,
      input: { occurrenceStartsAt: string },
      options?: RequestOptions,
    ): Promise<MemberRoomStatus>;
    joinCallRoom(
      eventId: string,
      input: { occurrence_starts_at: string },
      options: WriteOptions,
    ): Promise<MemberRoomJoin>;
  };
  guide: {
    thread(options?: GuideThreadOptions): Promise<GuideThread>;
    sendTurn(
      input: { text: string; character?: string; surface_context?: AppSurfaceContext },
      options: WriteOptions,
    ): Promise<GuideTurn>;
    getTurn(turnId: string, options?: RequestOptions): Promise<GuideTurn>;
    waitForTurn(turnId: string, options?: WaitForTurnOptions): Promise<GuideTurn>;
    approvals(options?: GuideThreadOptions): Promise<Page<GuideApproval>>;
    answerApproval(
      approvalId: string,
      input: { answer: "yes" | "no" },
      options: WriteOptions,
    ): Promise<GuideAnswer>;
  };
}

export interface PolynetApp {
  readonly appId: string;
  readonly apiOrigin: string;
  readonly webOrigin: string;
  oauth: {
    authorize(input: {
      redirectUri: string;
      state: string;
      codeChallenge: string;
      scopes?: readonly MemberScope[];
    }): URL;
    exchange(input: {
      code: string;
      redirectUri: string;
      codeVerifier: string;
      signal?: AbortSignal;
    }): Promise<IdentityGrant | MemberGrant>;
    revoke(memberToken: string, options?: RequestOptions): Promise<void>;
  };
  connection: {
    verify(options?: RequestOptions): Promise<AppConnectionInfo>;
    doctor(options?: RequestOptions): Promise<AppDoctorReport>;
    sendTestWebhook(options?: RequestOptions): Promise<AppDoctorTestEventResult>;
  };
  checkout: {
    /** Server-only preflight. Never starts checkout or grants a membership. */
    checkExternal(email: string, expected: ExternalCheckoutTerms, options?: RequestOptions): Promise<CheckoutCheck>;
  };
  purchases: {
    getAccess(email: string, options?: RequestOptions): Promise<MemberAccess>;
    getPolynetPurchase(email: string, options?: RequestOptions): Promise<PolynetPurchaseResult>;
  };
  sales: {
    report(input: ReportAppSaleInput, options?: RequestOptions): Promise<ReportAppSaleResult>;
  };
  webhooks: {
    verify(input: VerifyPolynetWebhookInput): Promise<VerifyPolynetWebhookResult>;
  };
  member(memberToken: string): MemberClient;
}

const DEFAULT_WEB_ORIGIN = "https://www.polynet.ai";
const SAFE_RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_AUTO_RETRY_DELAY_MS = 2_000;

function normalizeOrigin(raw: string, field: string): string {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: `${field} must be a valid URL.`,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: `${field} must use http or https.`,
    });
  }
  return parsed.origin;
}

function encodePathSegment(value: string, field: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    throw new PolynetError({
      status: 400,
      code: "invalid_request",
      message: `${field} is required.`,
    });
  }
  return encodeURIComponent(trimmed);
}

function buildListQuery(options?: {
  cursor?: string;
  limit?: number;
  section?: "shared" | "private";
  from?: string;
  to?: string;
  character?: string;
}): string {
  if (!options) return "";
  const params = new URLSearchParams();
  if (options.section) params.set("section", options.section);
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  if (options.character) params.set("character", options.character);
  if (options.cursor) params.set("cursor", options.cursor);
  if (typeof options.limit === "number") params.set("limit", String(options.limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

function requireIdempotencyKey(options?: WriteOptions): string {
  const key = String(options?.idempotencyKey ?? "").trim();
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw new PolynetError({
      status: 400,
      code: "invalid_idempotency_key",
      message: "A valid printable ASCII idempotencyKey (1-128 chars) is required for write calls.",
    });
  }
  return key;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJsonWithSafeReadRetry<T>(params: {
  url: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<T> {
  let attempt = 0;
  const maxAttempts = 3;
  while (true) {
    attempt += 1;
    const response = await params.fetchImpl(params.url, {
      method: "GET",
      headers: params.headers,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (response.ok) {
      return (await response.json()) as T;
    }
    const err = await parsePolynetError(response);
    if (!SAFE_RETRY_STATUSES.has(response.status) || attempt >= maxAttempts) {
      throw err;
    }
    // Never clamp long server Retry-After delays down to a tight loop: return
    // the typed PolynetError immediately so callers can honor retryAfterMs.
    if (typeof err.retryAfterMs === "number" && err.retryAfterMs > MAX_AUTO_RETRY_DELAY_MS) {
      throw err;
    }
    const backoffMs = err.retryAfterMs ?? 200 * attempt;
    await sleep(backoffMs, params.signal);
  }
}

async function postJson<T>(params: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  options: WriteOptions;
  fetchImpl: typeof fetch;
}): Promise<T> {
  const idempotencyKey = requireIdempotencyKey(params.options);
  const response = await params.fetchImpl(params.url, {
    method: "POST",
    headers: {
      ...params.headers,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(params.body),
    ...(params.options.signal ? { signal: params.options.signal } : {}),
  });
  if (!response.ok) {
    throw await parsePolynetError(response);
  }
  return (await response.json()) as T;
}

export function createPolynetApp(config: AppConfig): PolynetApp {
  const appId = String(config.appId ?? "").trim();
  const appSecret = String(config.appSecret ?? "").trim();
  if (!appId) {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: "appId is required.",
    });
  }
  if (!/^psk_[a-f0-9]{48}$/.test(appSecret)) {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: "appSecret must be a valid PolyNet app secret.",
    });
  }
  const apiOrigin = normalizeOrigin(config.apiOrigin, "apiOrigin");
  const webOrigin = normalizeOrigin(config.webOrigin ?? DEFAULT_WEB_ORIGIN, "webOrigin");
  const fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);

  return {
    appId,
    apiOrigin,
    webOrigin,
    oauth: {
      authorize(input) {
        return buildAuthorizeUrl({
          appId,
          webOrigin,
          redirectUri: input.redirectUri,
          state: input.state,
          codeChallenge: input.codeChallenge,
          scopes: input.scopes,
        });
      },
      async exchange(input) {
        return await exchangeAuthorizationCode({
          apiOrigin,
          appSecret,
          fetchImpl,
          code: input.code,
          redirectUri: input.redirectUri,
          codeVerifier: input.codeVerifier,
          signal: input.signal,
        });
      },
      async revoke(memberToken, options) {
        await revokeMemberToken({
          apiOrigin,
          appSecret,
          fetchImpl,
          memberToken,
          signal: options?.signal,
        });
      },
    },
    connection: {
      async verify(options) {
        const result = await fetchJsonWithSafeReadRetry<AppConnectionInfo>({
          url: `${apiOrigin}/apps/v1/connection`,
          headers: {
            authorization: `Bearer ${appSecret}`,
            accept: "application/json",
          },
          fetchImpl,
          signal: options?.signal,
        });
        if (!result || result.app_id !== appId) {
          throw new PolynetError({
            status: 502,
            code: "connection_app_mismatch",
            message: "Polynet connection check returned an unexpected app_id.",
          });
        }
        return result;
      },
      async doctor(options) {
        const result = await fetchJsonWithSafeReadRetry<AppDoctorReport>({
          url: `${apiOrigin}/apps/v1/doctor`,
          headers: {
            authorization: `Bearer ${appSecret}`,
            accept: "application/json",
          },
          fetchImpl,
          signal: options?.signal,
        });
        if (!result || result.app_id !== appId) {
          throw new PolynetError({
            status: 502,
            code: "connection_app_mismatch",
            message: "Polynet doctor check returned an unexpected app_id.",
          });
        }
        return result;
      },
      async sendTestWebhook(options) {
        const response = await fetchImpl(`${apiOrigin}/apps/v1/doctor/test-event`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${appSecret}`,
            accept: "application/json",
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) {
          throw await parsePolynetError(response);
        }
        return (await response.json()) as AppDoctorTestEventResult;
      },
    },
    checkout: {
      async checkExternal(email, expected, options) {
        const buyer = typeof email === "string" ? email.trim().toLowerCase() : "";
        if (!buyer || typeof expected?.tier !== "string" || !expected.tier.trim() ||
            typeof expected.pod !== "string" || !expected.pod.trim() ||
            !Array.isArray(expected.grants) || !expected.grants.length ||
            expected.grants.some(grant => typeof grant !== "string" || !grant.trim()) ||
            new Set(expected.grants).size !== expected.grants.length) {
          throw new PolynetError({ status: 400, code: "invalid_request", message: "Buyer email, external plan, grants and pod are required." });
        }
        const external = { tier: expected.tier, grants: [...expected.grants], pod: expected.pod };
        const response = await fetchImpl(apiOrigin + "/apps/v1/checkout", {
          method: "POST", redirect: "error",
          headers: { authorization: "Bearer " + appSecret, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ email: buyer, external }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw await parsePolynetError(response);
        const result = await response.json() as CheckoutCheck & { external?: ExternalCheckoutTerms };
        const terms = result?.external;
        if (result?.app_id !== appId || !["clear", "pending", "held", "unavailable"].includes(result.status) ||
            (result.status === "clear" && (terms?.tier !== external.tier || terms.pod !== external.pod ||
              Object.keys(terms).length !== 3 ||
              !Array.isArray(terms?.grants) || terms.grants.length !== external.grants.length ||
              !external.grants.every(g => terms.grants.includes(g))))) {
          throw new PolynetError({ status: 502, code: "checkout_unconfirmed", message: "PolyNet did not confirm this checkout." });
        }
        return { app_id: appId, status: result.status };
      },
    },
    purchases: {
      async getAccess(email, options) {
        const normalized = String(email ?? "").trim().toLowerCase();
        if (!normalized || !normalized.includes("@")) {
          throw new PolynetError({
            status: 400,
            code: "email_required",
            message: "A valid email address is required.",
          });
        }
        return await fetchJsonWithSafeReadRetry<MemberAccess>({
          url: `${apiOrigin}/apps/v1/access?email=${encodeURIComponent(normalized)}`,
          headers: {
            authorization: `Bearer ${appSecret}`,
            accept: "application/json",
          },
          fetchImpl,
          signal: options?.signal,
        });
      },
      async getPolynetPurchase(email, options) {
        const normalized = String(email ?? "").trim().toLowerCase();
        if (!normalized || !normalized.includes("@")) {
          throw new PolynetError({
            status: 400,
            code: "email_required",
            message: "A valid email address is required.",
          });
        }
        const raw = await fetchJsonWithSafeReadRetry<Record<string, unknown>>({
          url: `${apiOrigin}/apps/v1/access?email=${encodeURIComponent(normalized)}&source=polynet`,
          headers: {
            authorization: `Bearer ${appSecret}`,
            accept: "application/json",
          },
          fetchImpl,
          signal: options?.signal,
        });
        const validBase =
          raw &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          raw.source === "polynet" &&
          raw.app_id === appId &&
          typeof raw.allowed === "boolean" &&
          Array.isArray(raw.grants) &&
          raw.grants.every((item): item is string => typeof item === "string");
        if (!validBase) {
          throw new PolynetError({
            status: 502,
            code: "purchase_binding_invalid",
            message: "Polynet purchase response did not match source=polynet and configured app_id.",
          });
        }
        if (raw.allowed === false) {
          const denied: PolynetPurchaseAccess = {
            source: "polynet",
            app_id: appId,
            allowed: false,
            tier: null,
            grants: [],
          };
          return {
            ...denied,
            accessUntilMs: null,
            hasGrant: () => false,
          };
        }
        const validAllowed =
          typeof raw.member_id === "string" &&
          /^pusr_[a-f0-9]{32}$/.test(raw.member_id) &&
          Number.isSafeInteger(raw.period_end_ms) &&
          typeof raw.cancel_at_period_end === "boolean" &&
          (raw.access_until_ms === undefined || Number.isSafeInteger(raw.access_until_ms));
        if (!validAllowed) {
          throw new PolynetError({
            status: 502,
            code: "purchase_binding_invalid",
            message: "Polynet purchase response was missing required subscription fields.",
          });
        }
        const purchase = raw as unknown as Extract<PolynetPurchaseAccess, { allowed: true }>;
        const accessUntilMs =
          typeof purchase.access_until_ms === "number"
            ? purchase.access_until_ms
            : purchase.period_end_ms;
        return {
          ...purchase,
          accessUntilMs,
          hasGrant(grant: string) {
            return purchase.grants.includes(grant);
          },
        };
      },
    },
    sales: {
      async report(input, options) {
        const normalized = String(input.email ?? "").trim().toLowerCase();
        if (!normalized || !normalized.includes("@") || typeof input.active !== "boolean") {
          throw new PolynetError({
            status: 400,
            code: "email_and_active_required",
            message: "A valid email address and boolean active flag are required.",
          });
        }
        const payload: Record<string, unknown> = {
          email: normalized,
          active: input.active,
          ...(input.occurred_at_ms !== undefined ? { occurred_at_ms: input.occurred_at_ms } : {}),
          ...(input.active && input.tier && input.tier !== "member" ? { tier: input.tier } : {}),
          ...(input.external_ref ? { external_ref: input.external_ref } : {}),
          ...(input.attribution ? { attribution: input.attribution } : {}),
          ...(input.revenue ? { revenue: input.revenue } : {}),
        };
        const response = await fetchImpl(`${apiOrigin}/apps/v1/sales`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${appSecret}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(payload),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) {
          throw await parsePolynetError(response);
        }
        const body = (await response.json()) as Record<string, unknown> | null;
        const validOutcomes: ReadonlySet<ReportAppSaleOutcome> = new Set([
          "ignored_stale",
          "in",
          "waiting_for_account",
          "kept_out",
          "ended",
          "kept_by_other_access",
        ]);
        const outcome = typeof body?.outcome === "string" ? body.outcome : "";
        if (!validOutcomes.has(outcome as ReportAppSaleOutcome)) {
          throw new PolynetError({
            status: 502,
            code: "sale_report_unconfirmed",
            message: "Polynet sales endpoint returned an unexpected outcome.",
          });
        }
        return { outcome: outcome as ReportAppSaleOutcome };
      },
    },
    webhooks: {
      verify: verifyPolynetWebhook,
    },
    member(memberToken) {
      const token = String(memberToken ?? "").trim();
      if (!/^pmem_[a-f0-9]{64}$/.test(token)) {
        throw new PolynetError({
          status: 401,
          code: "member_session_invalid",
          message: "Invalid PolyNet member token.",
        });
      }
      const headers = {
        authorization: `Bearer ${appSecret}`,
        "x-polynet-member-token": token,
        accept: "application/json",
      };
      const base = `${apiOrigin}/apps/v1/member`;
      const get = <T>(path: string, signal?: AbortSignal) =>
        fetchJsonWithSafeReadRetry<T>({
          url: `${base}${path}`,
          headers,
          fetchImpl,
          signal,
        });
      const post = <T>(path: string, body: unknown, options: WriteOptions) =>
        postJson<T>({
          url: `${base}${path}`,
          headers,
          body,
          options,
          fetchImpl,
        });

      return {
        async me(options) {
          return await get<MemberMe>("/me", options?.signal);
        },
        changes: {
          async list(options) {
            return await get<MemberChangesPage>(
              `/changes${buildListQuery(options)}`,
              options?.signal,
            );
          },
        },
        characters: {
          async list(options) {
            return await get<Page<MemberCharacter>>(
              `/characters${buildListQuery(options)}`,
              options?.signal,
            );
          },
        },
        channels: {
          async list(options) {
            return await get<Page<MemberChannel>>(
              `/channels${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async markRead(slug, input, options) {
            const safeSlug = encodePathSegment(slug, "slug");
            return await post<MarkReadResult>(
              `/channels/${safeSlug}/mark_read`,
              input,
              options,
            );
          },
        },
        threads: {
          async list(channelSlug, options) {
            const safeSlug = encodePathSegment(channelSlug, "channelSlug");
            return await get<Page<MemberThread>>(
              `/channels/${safeSlug}/threads${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async get(threadId, options) {
            const safeId = encodePathSegment(threadId, "threadId");
            return await get<MemberThread>(`/threads/${safeId}`, options?.signal);
          },
          async create(channelSlug, input, options) {
            const safeSlug = encodePathSegment(channelSlug, "channelSlug");
            return await post<MemberThread>(
              `/channels/${safeSlug}/threads`,
              input,
              options,
            );
          },
          async replies(threadId, options) {
            const safeId = encodePathSegment(threadId, "threadId");
            return await get<Page<MemberReply>>(
              `/threads/${safeId}/replies${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async reply(threadId, input, options) {
            const safeId = encodePathSegment(threadId, "threadId");
            return await post<MemberReply>(
              `/threads/${safeId}/replies`,
              input,
              options,
            );
          },
        },
        reactions: {
          async set(input, options) {
            return await post<ReactionResult>("/reactions", input, options);
          },
        },
        courses: {
          async list(options) {
            return await get<Page<MemberCourse>>(
              `/courses${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async get(courseId, options) {
            const safeId = encodePathSegment(courseId, "courseId");
            return await get<MemberCourse>(`/courses/${safeId}`, options?.signal);
          },
          async lessons(courseId, options) {
            const safeId = encodePathSegment(courseId, "courseId");
            return await get<Page<MemberLessonSummary>>(
              `/courses/${safeId}/lessons${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async progress(courseId, options) {
            const safeId = encodePathSegment(courseId, "courseId");
            return await get<CourseProgressPage>(
              `/courses/${safeId}/progress${buildListQuery(options)}`,
              options?.signal,
            );
          },
        },
        lessons: {
          async get(lessonId, options) {
            const safeId = encodePathSegment(lessonId, "lessonId");
            return await get<MemberLesson>(`/lessons/${safeId}`, options?.signal);
          },
          async setDone(lessonId, input, options) {
            const safeId = encodePathSegment(lessonId, "lessonId");
            return await post<LessonProgressResult>(
              `/lessons/${safeId}/progress`,
              input,
              options,
            );
          },
        },
        pods: {
          async list(options) {
            return await get<Page<MemberPod>>(
              `/pods${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async get(slug, options) {
            const safeSlug = encodePathSegment(slug, "slug");
            return await get<MemberPod>(`/pods/${safeSlug}`, options?.signal);
          },
          async requestJoin(slug, options) {
            const safeSlug = encodePathSegment(slug, "slug");
            return await post<PodJoinResult>(`/pods/${safeSlug}/request_join`, {}, options);
          },
        },
        events: {
          async list(options) {
            return await get<Page<MemberEventOccurrence>>(
              `/events${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async get(eventId, input, options) {
            const safeId = encodePathSegment(eventId, "eventId");
            const qs = new URLSearchParams({ occurrence_starts_at: input.occurrenceStartsAt }).toString();
            return await get<MemberEventOccurrence>(`/events/${safeId}?${qs}`, options?.signal);
          },
          async callRoom(eventId, input, options) {
            const safeId = encodePathSegment(eventId, "eventId");
            const qs = new URLSearchParams({ occurrence_starts_at: input.occurrenceStartsAt }).toString();
            return await get<MemberRoomStatus>(`/events/${safeId}/call_room?${qs}`, options?.signal);
          },
          async joinCallRoom(eventId, input, options) {
            const safeId = encodePathSegment(eventId, "eventId");
            return await post<MemberRoomJoin>(`/events/${safeId}/call_room_join`, input, options);
          },
        },
        guide: {
          async thread(options) {
            return await get<GuideThread>(`/guide/thread${buildListQuery(options)}`, options?.signal);
          },
          async sendTurn(input, options) {
            return await post<GuideTurn>("/guide/turns", input, options);
          },
          async getTurn(turnId, options) {
            const safeId = encodePathSegment(turnId, "turnId");
            return await get<GuideTurn>(`/guide/turns/${safeId}`, options?.signal);
          },
          async waitForTurn(turnId, options) {
            const safeId = encodePathSegment(turnId, "turnId");
            const intervals = options?.pollIntervalsMs ?? [1_500, 2_000, 3_000, 5_000];
            const timeoutMs = options?.timeoutMs ?? 90_000;
            const deadline = Date.now() + timeoutMs;
            let pollIndex = 0;
            while (true) {
              const turn = await get<GuideTurn>(`/guide/turns/${safeId}`, options?.signal);
              options?.onPoll?.(turn);
              if (turn.status !== "queued" && turn.status !== "running") {
                return turn;
              }
              if (Date.now() >= deadline) {
                throw new PolynetError({
                  status: 504,
                  code: "guide_turn_timeout",
                  message: "Timed out waiting for the community Guide turn to finish.",
                });
              }
              const fallbackDelay = intervals[Math.min(pollIndex, intervals.length - 1)] ?? 5_000;
              const waitMs = Math.max(
                100,
                Math.min(
                  typeof turn.poll_after_ms === "number" && turn.poll_after_ms > 0
                    ? turn.poll_after_ms
                    : fallbackDelay,
                  Math.max(100, deadline - Date.now()),
                ),
              );
              pollIndex += 1;
              await sleep(waitMs, options?.signal);
            }
          },
          async approvals(options) {
            return await get<Page<GuideApproval>>(
              `/guide/approvals${buildListQuery(options)}`,
              options?.signal,
            );
          },
          async answerApproval(approvalId, input, options) {
            const safeId = encodePathSegment(approvalId, "approvalId");
            return await post<GuideAnswer>(`/guide/approvals/${safeId}/answer`, input, options);
          },
        },
      };
    },
  };
}
