import type {
  AppSurfaceContext,
  ChannelListOptions,
  CourseProgressPage,
  EventListOptions,
  GuideAnswer,
  GuideApproval,
  GuideThread,
  GuideTurn,
  LessonProgressResult,
  ListOptions,
  MarkReadResult,
  MemberAccess,
  MemberChannel,
  MemberCourse,
  MemberEventOccurrence,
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
  PublicAppAdmission,
  ReactionResult,
  RequestOptions,
  WaitForTurnOptions,
  WriteOptions,
} from "./contracts.ts";
import { parsePolynetError, PolynetError } from "./errors.ts";
import { buildAuthorizeUrl, createPkcePair, randomBase64Url } from "./oauth.ts";

export type PublicAppConfig = {
  client_id: string;
  community: { slug: string; name: string };
  web_origin: string;
  scopes: MemberScope[];
  admission: PublicAppAdmission;
};

export type PublicBrowserUser = {
  id: string;
  name: string | null;
  avatar_url: string | null;
};

export type PublicBrowserSession = {
  user: PublicBrowserUser;
  access: MemberAccess;
  scopes: MemberScope[];
  expiresAt: number;
};

export type BrowserConnectConfig = {
  community: string;
  apiOrigin?: string;
  webOrigin?: string;
  redirectUri?: string;
  scopes?: readonly MemberScope[];
  fetch?: typeof fetch;
  storage?: Storage;
  location?: Location;
  history?: History;
};

export type BrowserCallbackResult =
  | { status: "none" }
  | { status: "signed_in"; session: PublicBrowserSession; returnTo: string | null }
  | { status: "denied" }
  | { status: "error"; code: string; message: string };

export interface PolynetBrowserClient {
  readonly community: string;
  readonly apiOrigin: string;
  discover(options?: RequestOptions): Promise<PublicAppConfig>;
  signIn(options?: { returnTo?: string; scopes?: readonly MemberScope[] }): Promise<URL>;
  handleCallback(options?: RequestOptions): Promise<BrowserCallbackResult>;
  signOut(options?: RequestOptions): Promise<void>;
  isSignedIn(): boolean;
  getSession(): PublicBrowserSession | null;
  onSessionExpired(listener: () => void): () => void;
  me(options?: RequestOptions): Promise<MemberMe>;
  channels: {
    list(options?: ChannelListOptions): Promise<Page<MemberChannel>>;
    markRead(
      slug: string,
      input: { through_at_ms?: number },
      options?: Partial<WriteOptions>,
    ): Promise<MarkReadResult>;
  };
  threads: {
    list(channelSlug: string, options?: ListOptions): Promise<Page<MemberThread>>;
    get(threadId: string, options?: RequestOptions): Promise<MemberThread>;
    create(
      channelSlug: string,
      input: { text: string },
      options?: Partial<WriteOptions>,
    ): Promise<MemberThread>;
    replies(threadId: string, options?: ListOptions): Promise<Page<MemberReply>>;
    reply(
      threadId: string,
      input: { text: string },
      options?: Partial<WriteOptions>,
    ): Promise<MemberReply>;
  };
  reactions: {
    set(
      input: { target_type: "root" | "reply"; target_id: string; emoji: string; on: boolean },
      options?: Partial<WriteOptions>,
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
      options?: Partial<WriteOptions>,
    ): Promise<LessonProgressResult>;
  };
  pods: {
    list(options?: ListOptions): Promise<Page<MemberPod>>;
    get(slug: string, options?: RequestOptions): Promise<MemberPod>;
    requestJoin(slug: string, options?: Partial<WriteOptions>): Promise<PodJoinResult>;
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
      options?: Partial<WriteOptions>,
    ): Promise<MemberRoomJoin>;
  };
  guide: {
    thread(options?: ListOptions): Promise<GuideThread>;
    sendTurn(
      input: { text: string; surface_context?: AppSurfaceContext },
      options?: Partial<WriteOptions>,
    ): Promise<GuideTurn>;
    getTurn(turnId: string, options?: RequestOptions): Promise<GuideTurn>;
    waitForTurn(turnId: string, options?: WaitForTurnOptions): Promise<GuideTurn>;
    approvals(options?: ListOptions): Promise<Page<GuideApproval>>;
    answerApproval(
      approvalId: string,
      input: { answer: "yes" | "no" },
      options?: Partial<WriteOptions>,
    ): Promise<GuideAnswer>;
  };
}

const DEFAULT_API_ORIGIN = "https://wry-hawk-715.convex.site";
const DEFAULT_SCOPES: readonly MemberScope[] = ["member:read", "member:write", "guide:chat"];
const PKCE_TX_TTL_MS = 10 * 60_000;

type StoredPkceTx = {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  returnTo: string | null;
  expiresAt: number;
};

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `k_${Date.now()}_${randomBase64Url(12)}`;
}

function encodeSegment(value: string, field: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    throw new PolynetError({ status: 400, code: "invalid_request", message: `${field} is required.` });
  }
  return encodeURIComponent(trimmed);
}

function buildQuery(options?: {
  cursor?: string;
  limit?: number;
  section?: "shared" | "private";
  from?: string;
  to?: string;
}): string {
  if (!options) return "";
  const params = new URLSearchParams();
  if (options.section) params.set("section", options.section);
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  if (options.cursor) params.set("cursor", options.cursor);
  if (typeof options.limit === "number") params.set("limit", String(options.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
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

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function connect(config: BrowserConnectConfig): PolynetBrowserClient {
  const community = String(config.community ?? "").trim().toLowerCase();
  if (!community) {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: "community slug is required.",
    });
  }
  const apiOrigin = new URL(String(config.apiOrigin ?? DEFAULT_API_ORIGIN).trim()).origin;
  const fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
  const getStorage = () => config.storage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : null);
  const getLocation = () => config.location ?? (typeof location !== "undefined" ? location : null);
  const getHistory = () => config.history ?? (typeof history !== "undefined" ? history : null);
  const txKey = `polynet.pkce.tx.v1:${community}`;

  let discovered: PublicAppConfig | null = null;
  let activeToken: string | null = null;
  let activeClientId: string | null = null;
  let activeSession: PublicBrowserSession | null = null;
  const expiryListeners = new Set<() => void>();

  function clearMemorySession(notify = false) {
    const hadSession = activeToken !== null;
    activeToken = null;
    activeSession = null;
    if (notify && hadSession) {
      for (const listener of expiryListeners) {
        try {
          listener();
        } catch {
          // Ignore listener errors.
        }
      }
    }
  }

  function requireToken(): string {
    if (!activeToken || !activeSession || activeSession.expiresAt <= Date.now()) {
      clearMemorySession(true);
      throw new PolynetError({
        status: 401,
        code: "member_session_expired",
        message: "Sign in with PolyNet to continue.",
      });
    }
    return activeToken;
  }

  async function discover(options?: RequestOptions): Promise<PublicAppConfig> {
    if (discovered) return discovered;
    const res = await fetchImpl(
      `${apiOrigin}/apps/v1/public/config?community=${encodeURIComponent(community)}`,
      {
        method: "GET",
        credentials: "omit",
        headers: { accept: "application/json" },
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    if (!res.ok) throw await parsePolynetError(res);
    const data = (await res.json()) as PublicAppConfig;
    discovered = data;
    activeClientId = data.client_id;
    return data;
  }

  async function memberGet<T>(path: string, signal?: AbortSignal): Promise<T> {
    const token = requireToken();
    const res = await fetchImpl(`${apiOrigin}/apps/v1/member${path}`, {
      method: "GET",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401) {
      clearMemorySession(true);
      throw await parsePolynetError(res);
    }
    if (!res.ok) throw await parsePolynetError(res);
    return (await res.json()) as T;
  }

  async function memberPost<T>(
    path: string,
    body: unknown,
    options?: Partial<WriteOptions>,
  ): Promise<T> {
    const token = requireToken();
    const key = options?.idempotencyKey?.trim() || generateIdempotencyKey();
    const res = await fetchImpl(`${apiOrigin}/apps/v1/member${path}`, {
      method: "POST",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (res.status === 401) {
      clearMemorySession(true);
      throw await parsePolynetError(res);
    }
    if (!res.ok) throw await parsePolynetError(res);
    return (await res.json()) as T;
  }

  function defaultRedirectUri(): string {
    if (config.redirectUri) return config.redirectUri;
    const loc = getLocation();
    if (!loc) {
      throw new PolynetError({
        status: 400,
        code: "invalid_config",
        message: "redirectUri is required outside a browser location context.",
      });
    }
    return `${loc.origin}${loc.pathname}`;
  }

  return {
    community,
    apiOrigin,
    discover,
    async signIn(options) {
      const pub = await discover();
      const { codeVerifier, codeChallenge } = await createPkcePair();
      const state = randomBase64Url(32);
      const redirectUri = defaultRedirectUri();
      const scopes = options?.scopes ?? config.scopes ?? pub.scopes ?? DEFAULT_SCOPES;
      const webOrigin = config.webOrigin ?? pub.web_origin;
      const loc = getLocation();
      const returnTo = options?.returnTo ?? (loc ? `${loc.pathname}${loc.hash}` : null);

      const tx: StoredPkceTx = {
        state,
        codeVerifier,
        clientId: pub.client_id,
        redirectUri,
        returnTo,
        expiresAt: Date.now() + PKCE_TX_TTL_MS,
      };
      getStorage()?.setItem(txKey, JSON.stringify(tx));

      const url = buildAuthorizeUrl({
        appId: pub.client_id,
        webOrigin,
        redirectUri,
        state,
        codeChallenge,
        scopes,
      });
      if (loc && typeof loc.assign === "function") {
        loc.assign(url.toString());
      }
      return url;
    },
    async handleCallback(options) {
      const loc = getLocation();
      if (!loc) return { status: "none" };
      const params = new URLSearchParams(loc.search);
      const code = params.get("code")?.trim() || "";
      const state = params.get("state")?.trim() || "";
      const oauthError = params.get("error")?.trim() || "";
      if (!code && !oauthError) return { status: "none" };

      const storage = getStorage();
      const rawTx = storage?.getItem(txKey) ?? null;
      storage?.removeItem(txKey);

      let tx: StoredPkceTx | null = null;
      if (rawTx) {
        try {
          tx = JSON.parse(rawTx) as StoredPkceTx;
        } catch {
          tx = null;
        }
      }

      // Immediately scrub OAuth parameters from the browser address bar.
      const cleanUrl = new URL(loc.href);
      cleanUrl.searchParams.delete("code");
      cleanUrl.searchParams.delete("state");
      cleanUrl.searchParams.delete("error");
      cleanUrl.searchParams.delete("error_description");
      const targetUrl = tx?.returnTo && tx.returnTo.startsWith("/") && !tx.returnTo.startsWith("//")
        ? tx.returnTo
        : `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`;
      getHistory()?.replaceState(null, "", targetUrl);

      if (oauthError) {
        return oauthError === "access_denied"
          ? { status: "denied" }
          : { status: "error", code: oauthError, message: "PolyNet sign-in failed." };
      }

      if (!tx || !state || tx.expiresAt <= Date.now() || !timingSafeEqual(tx.state, state)) {
        return { status: "error", code: "invalid_state", message: "Sign-in state expired. Please try again." };
      }

      const res = await fetchImpl(`${apiOrigin}/apps/v1/oauth/token`, {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: tx.clientId,
          code,
          redirect_uri: tx.redirectUri,
          code_verifier: tx.codeVerifier,
        }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        const err = await parsePolynetError(res);
        return { status: "error", code: err.code, message: err.message };
      }
      const data = (await res.json()) as {
        user: PublicBrowserUser;
        access: MemberAccess;
        member_token: string;
        expires_in: number;
        scope: string;
      };
      if (!/^pmem_[a-f0-9]{64}$/.test(String(data.member_token ?? ""))) {
        return { status: "error", code: "invalid_grant", message: "Missing member token." };
      }
      const ttlSeconds = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 14400;
      activeToken = data.member_token;
      activeClientId = tx.clientId;
      activeSession = {
        user: data.user,
        access: data.access,
        scopes: String(data.scope ?? "")
          .split(/\s+/)
          .filter(Boolean) as MemberScope[],
        expiresAt: Date.now() + ttlSeconds * 1000,
      };
      return { status: "signed_in", session: activeSession, returnTo: tx.returnTo };
    },
    async signOut(options) {
      const token = activeToken;
      const clientId = activeClientId ?? discovered?.client_id ?? null;
      clearMemorySession(false);
      if (!token || !clientId) return;
      try {
        await fetchImpl(`${apiOrigin}/apps/v1/oauth/revoke`, {
          method: "POST",
          credentials: "omit",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ client_id: clientId, token }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      } catch {
        // Memory session is already cleared.
      }
    },
    isSignedIn() {
      return Boolean(activeToken && activeSession && activeSession.expiresAt > Date.now());
    },
    getSession() {
      if (!activeToken || !activeSession || activeSession.expiresAt <= Date.now()) return null;
      return activeSession;
    },
    onSessionExpired(listener) {
      expiryListeners.add(listener);
      return () => expiryListeners.delete(listener);
    },
    me: (options) => memberGet<MemberMe>("/me", options?.signal),
    channels: {
      list: (options) => memberGet<Page<MemberChannel>>(`/channels${buildQuery(options)}`, options?.signal),
      markRead: (slug, input, options) =>
        memberPost<MarkReadResult>(`/channels/${encodeSegment(slug, "slug")}/mark_read`, input, options),
    },
    threads: {
      list: (channelSlug, options) =>
        memberGet<Page<MemberThread>>(
          `/channels/${encodeSegment(channelSlug, "channelSlug")}/threads${buildQuery(options)}`,
          options?.signal,
        ),
      get: (threadId, options) =>
        memberGet<MemberThread>(`/threads/${encodeSegment(threadId, "threadId")}`, options?.signal),
      create: (channelSlug, input, options) =>
        memberPost<MemberThread>(`/channels/${encodeSegment(channelSlug, "channelSlug")}/threads`, input, options),
      replies: (threadId, options) =>
        memberGet<Page<MemberReply>>(
          `/threads/${encodeSegment(threadId, "threadId")}/replies${buildQuery(options)}`,
          options?.signal,
        ),
      reply: (threadId, input, options) =>
        memberPost<MemberReply>(`/threads/${encodeSegment(threadId, "threadId")}/replies`, input, options),
    },
    reactions: {
      set: (input, options) => memberPost<ReactionResult>("/reactions", input, options),
    },
    courses: {
      list: (options) => memberGet<Page<MemberCourse>>(`/courses${buildQuery(options)}`, options?.signal),
      get: (courseId, options) =>
        memberGet<MemberCourse>(`/courses/${encodeSegment(courseId, "courseId")}`, options?.signal),
      lessons: (courseId, options) =>
        memberGet<Page<MemberLessonSummary>>(
          `/courses/${encodeSegment(courseId, "courseId")}/lessons${buildQuery(options)}`,
          options?.signal,
        ),
      progress: (courseId, options) =>
        memberGet<CourseProgressPage>(
          `/courses/${encodeSegment(courseId, "courseId")}/progress${buildQuery(options)}`,
          options?.signal,
        ),
    },
    lessons: {
      get: (lessonId, options) =>
        memberGet<MemberLesson>(`/lessons/${encodeSegment(lessonId, "lessonId")}`, options?.signal),
      setDone: (lessonId, input, options) =>
        memberPost<LessonProgressResult>(`/lessons/${encodeSegment(lessonId, "lessonId")}/progress`, input, options),
    },
    pods: {
      list: (options) => memberGet<Page<MemberPod>>(`/pods${buildQuery(options)}`, options?.signal),
      get: (slug, options) => memberGet<MemberPod>(`/pods/${encodeSegment(slug, "slug")}`, options?.signal),
      requestJoin: (slug, options) =>
        memberPost<PodJoinResult>(`/pods/${encodeSegment(slug, "slug")}/request_join`, {}, options),
    },
    events: {
      list: (options) => memberGet<Page<MemberEventOccurrence>>(`/events${buildQuery(options)}`, options?.signal),
      get: (eventId, input, options) => {
        const qs = new URLSearchParams({ occurrence_starts_at: input.occurrenceStartsAt }).toString();
        return memberGet<MemberEventOccurrence>(`/events/${encodeSegment(eventId, "eventId")}?${qs}`, options?.signal);
      },
      callRoom: (eventId, input, options) => {
        const qs = new URLSearchParams({ occurrence_starts_at: input.occurrenceStartsAt }).toString();
        return memberGet<MemberRoomStatus>(`/events/${encodeSegment(eventId, "eventId")}/call_room?${qs}`, options?.signal);
      },
      joinCallRoom: (eventId, input, options) =>
        memberPost<MemberRoomJoin>(`/events/${encodeSegment(eventId, "eventId")}/call_room_join`, input, options),
    },
    guide: {
      thread: (options) => memberGet<GuideThread>(`/guide/thread${buildQuery(options)}`, options?.signal),
      sendTurn: (input, options) => memberPost<GuideTurn>("/guide/turns", input, options),
      getTurn: (turnId, options) =>
        memberGet<GuideTurn>(`/guide/turns/${encodeSegment(turnId, "turnId")}`, options?.signal),
      async waitForTurn(turnId, options) {
        const safeId = encodeSegment(turnId, "turnId");
        const intervals = options?.pollIntervalsMs ?? [1_500, 2_000, 3_000, 5_000];
        const timeoutMs = options?.timeoutMs ?? 90_000;
        const deadline = Date.now() + timeoutMs;
        let idx = 0;
        while (true) {
          const turn = await memberGet<GuideTurn>(`/guide/turns/${safeId}`, options?.signal);
          options?.onPoll?.(turn);
          if (turn.status !== "queued" && turn.status !== "running") return turn;
          if (Date.now() >= deadline) {
            throw new PolynetError({ status: 504, code: "guide_turn_timeout", message: "Guide turn timed out." });
          }
          const fallback = intervals[Math.min(idx, intervals.length - 1)] ?? 5_000;
          const waitMs = Math.max(
            100,
            Math.min(
              typeof turn.poll_after_ms === "number" && turn.poll_after_ms > 0 ? turn.poll_after_ms : fallback,
              Math.max(100, deadline - Date.now()),
            ),
          );
          idx += 1;
          await sleep(waitMs, options?.signal);
        }
      },
      approvals: (options) => memberGet<Page<GuideApproval>>(`/guide/approvals${buildQuery(options)}`, options?.signal),
      answerApproval: (approvalId, input, options) =>
        memberPost<GuideAnswer>(`/guide/approvals/${encodeSegment(approvalId, "approvalId")}/answer`, input, options),
    },
  };
}
