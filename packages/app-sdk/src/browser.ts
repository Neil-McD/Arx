import type {
  AppSurfaceContext,
  ChannelListOptions,
  CourseProgressPage,
  EventListOptions,
  GuideAnswer,
  GuideApproval,
  GuideStreamEvent,
  GuideThread,
  GuideTurn,
  LessonProgressResult,
  ListOptions,
  MarkReadResult,
  MemberAccess,
  MemberChangesPage,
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
  StreamTurnOptions,
  WaitForTurnOptions,
  WriteOptions,
} from "./contracts.js";
import { parsePolynetError, PolynetError } from "./errors.js";
import { buildAuthorizeUrl, createPkcePair, randomBase64Url } from "./oauth.js";
import { parseSseStream } from "./sse.js";

export type {
  AppSurfaceContext,
  ChannelListOptions,
  CourseProgressPage,
  EventListOptions,
  GuideAnswer,
  GuideApproval,
  GuideStreamEvent,
  GuideThread,
  GuideTurn,
  LessonProgressResult,
  ListOptions,
  MarkReadResult,
  MemberAccess,
  MemberChange,
  MemberChangeKind,
  MemberChangeObjectType,
  MemberChangesPage,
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
  StreamTurnOptions,
  WaitForTurnOptions,
  WriteOptions,
} from "./contracts.js";
export { PolynetError, parsePolynetError, redactPolynetSecrets } from "./errors.js";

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
  /**
   * Persist the 4-hour member token in tab-scoped `sessionStorage` so reloads
   * and sibling client instances in the same tab stay signed in (never uses
   * `localStorage`). Defaults to `true`. Set `false` for memory-only sessions.
   */
  persistSession?: boolean;
  fetch?: typeof fetch;
  storage?: Storage;
  location?: Location;
  history?: History;
};

export type BrowserSignInOptions = {
  returnTo?: string;
  scopes?: readonly MemberScope[];
  /**
   * Optional JSON-serializable state (<= 32 KiB) carried across the OAuth
   * redirect inside the 35-minute PKCE transaction and returned once from
   * `handleCallback()` / `ready()`.
   */
  continuation?: unknown;
};

export type BrowserCallbackResult =
  | { status: "none" }
  | { status: "signed_in"; session: PublicBrowserSession; returnTo: string | null; continuation: unknown | null }
  | { status: "denied" }
  | { status: "error"; code: string; message: string };

export type BrowserReadyState =
  | {
      status: "member";
      config: PublicAppConfig;
      session: PublicBrowserSession;
      me: MemberMe;
      returnTo: string | null;
      continuation: unknown | null;
      fromCallback: boolean;
    }
  | { status: "guest"; config: PublicAppConfig }
  | { status: "denied"; config: PublicAppConfig }
  | { status: "unconfigured"; error: PolynetError }
  | { status: "error"; config: PublicAppConfig | null; code: string; message: string };

export interface PolynetBrowserClient {
  readonly community: string;
  readonly apiOrigin: string;
  ready(options?: RequestOptions): Promise<BrowserReadyState>;
  discover(options?: RequestOptions): Promise<PublicAppConfig>;
  signIn(options?: BrowserSignInOptions): Promise<URL>;
  handleCallback(options?: RequestOptions): Promise<BrowserCallbackResult>;
  signOut(options?: RequestOptions): Promise<void>;
  isSignedIn(): boolean;
  getSession(): PublicBrowserSession | null;
  onAuthChange(listener: (session: PublicBrowserSession | null) => void): () => void;
  onSessionExpired(listener: () => void): () => void;
  me(options?: RequestOptions): Promise<MemberMe>;
  changes: {
    list(options?: ListOptions): Promise<MemberChangesPage>;
  };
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
    streamTurn(turnId: string, options?: StreamTurnOptions): Promise<GuideTurn>;
    waitForTurn(turnId: string, options?: WaitForTurnOptions): Promise<GuideTurn>;
    approvals(options?: ListOptions): Promise<Page<GuideApproval>>;
    answerApproval(
      approvalId: string,
      input: { answer: "yes" | "no" },
      options?: Partial<WriteOptions>,
    ): Promise<GuideAnswer>;
  };
}

const DEFAULT_API_ORIGIN = "https://www.polynet.ai";
const DEFAULT_SCOPES: readonly MemberScope[] = ["member:read", "member:write", "guide:chat"];
const PKCE_TX_TTL_MS = 35 * 60_000;
const MAX_CONTINUATION_BYTES = 32_768;
const TOKEN_RE = /^pmem_[a-f0-9]{64}$/;

type StoredPkceTx = {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  returnTo: string | null;
  continuation?: unknown;
  expiresAt: number;
};

type StoredBrowserSession = {
  token: string;
  clientId: string;
  session: PublicBrowserSession;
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

function cleanReturnToFromLocation(loc: Location): string {
  const url = new URL(loc.href);
  url.searchParams.delete("code");
  url.searchParams.delete("state");
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  return `${url.pathname}${url.search}${url.hash}`;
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
  const persistSession = config.persistSession !== false;
  const fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
  const getStorage = () => config.storage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : null);
  const getLocation = () => config.location ?? (typeof location !== "undefined" ? location : null);
  const getHistory = () => config.history ?? (typeof history !== "undefined" ? history : null);
  const txKey = `polynet.pkce.tx.v1:${community}`;
  const sessionKey = `polynet.member.session.v1:${apiOrigin}:${community}`;

  let discovered: PublicAppConfig | null = null;
  let activeToken: string | null = null;
  let activeClientId: string | null = null;
  let activeSession: PublicBrowserSession | null = null;
  let sessionEpoch = 0;
  const expiryListeners = new Set<() => void>();
  const authListeners = new Set<(session: PublicBrowserSession | null) => void>();

  function emitAuth(session: PublicBrowserSession | null) {
    for (const listener of authListeners) {
      try {
        listener(session);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  function saveStoredSession(token: string, clientId: string, session: PublicBrowserSession) {
    if (!persistSession) return;
    try {
      const payload: StoredBrowserSession = { token, clientId, session };
      getStorage()?.setItem(sessionKey, JSON.stringify(payload));
    } catch {
      // Best-effort tab persistence.
    }
  }

  function removeStoredSession() {
    if (!persistSession) return;
    try {
      getStorage()?.removeItem(sessionKey);
    } catch {
      // Ignore storage errors.
    }
  }

  function loadStoredSession(): StoredBrowserSession | null {
    if (!persistSession) return null;
    try {
      const raw = getStorage()?.getItem(sessionKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredBrowserSession>;
      if (
        typeof parsed.token !== "string" ||
        !TOKEN_RE.test(parsed.token) ||
        typeof parsed.clientId !== "string" ||
        !parsed.clientId ||
        !parsed.session ||
        typeof parsed.session.expiresAt !== "number" ||
        parsed.session.expiresAt <= Date.now()
      ) {
        removeStoredSession();
        return null;
      }
      return parsed as StoredBrowserSession;
    } catch {
      removeStoredSession();
      return null;
    }
  }

  function setActiveSession(token: string, clientId: string, session: PublicBrowserSession, notify = true) {
    sessionEpoch += 1;
    activeToken = token;
    activeClientId = clientId;
    activeSession = session;
    saveStoredSession(token, clientId, session);
    if (notify) emitAuth(session);
  }

  function clearSession(notifyExpired = false, notifyAuth = true) {
    const hadSession = activeToken !== null;
    sessionEpoch += 1;
    activeToken = null;
    activeSession = null;
    removeStoredSession();
    if (notifyAuth && hadSession) emitAuth(null);
    if (notifyExpired && hadSession) {
      for (const listener of expiryListeners) {
        try {
          listener();
        } catch {
          // Ignore listener errors.
        }
      }
    }
  }

  // Hydrate any valid tab-scoped session immediately so sibling client instances
  // in the same tab see the active session right away (ready() still revalidates
  // live via GET /apps/v1/member/me).
  const initialStored = loadStoredSession();
  if (initialStored) {
    activeToken = initialStored.token;
    activeClientId = initialStored.clientId;
    activeSession = initialStored.session;
  }

  function requireToken(): { token: string; epoch: number } {
    if (!activeToken || !activeSession || activeSession.expiresAt <= Date.now()) {
      clearSession(true, true);
      throw new PolynetError({
        status: 401,
        code: "member_session_expired",
        message: "Sign in with PolyNet to continue.",
      });
    }
    return { token: activeToken, epoch: sessionEpoch };
  }

  async function handleFailedMemberResponse(res: Response, requestEpoch: number): Promise<never> {
    const err = await parsePolynetError(res);
    if (
      requestEpoch === sessionEpoch &&
      (res.status === 401 || (res.status === 403 && err.code === "member_access_denied"))
    ) {
      clearSession(true, true);
    }
    throw err;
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
    const { token, epoch } = requireToken();
    const res = await fetchImpl(`${apiOrigin}/apps/v1/member${path}`, {
      method: "GET",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return handleFailedMemberResponse(res, epoch);
    return (await res.json()) as T;
  }

  async function memberPost<T>(
    path: string,
    body: unknown,
    options?: Partial<WriteOptions>,
  ): Promise<T> {
    const { token, epoch } = requireToken();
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
    if (!res.ok) return handleFailedMemberResponse(res, epoch);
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

  async function handleCallback(options?: RequestOptions): Promise<BrowserCallbackResult> {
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

    // Immediately scrub OAuth parameters from the browser address bar while keeping other query params.
    const cleanTarget = cleanReturnToFromLocation(loc);
    const targetUrl =
      tx?.returnTo && tx.returnTo.startsWith("/") && !tx.returnTo.startsWith("//")
        ? tx.returnTo
        : cleanTarget;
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
    if (!TOKEN_RE.test(String(data.member_token ?? ""))) {
      return { status: "error", code: "invalid_grant", message: "Missing member token." };
    }
    const ttlSeconds = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 14400;
    const session: PublicBrowserSession = {
      user: data.user,
      access: data.access,
      scopes: String(data.scope ?? "")
        .split(/\s+/)
        .filter(Boolean) as MemberScope[],
      expiresAt: Date.now() + ttlSeconds * 1000,
    };
    setActiveSession(data.member_token, tx.clientId, session, true);
    return {
      status: "signed_in",
      session,
      returnTo: tx.returnTo,
      continuation: tx.continuation ?? null,
    };
  }

  async function waitForTurn(turnId: string, options?: WaitForTurnOptions): Promise<GuideTurn> {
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
  }

  async function streamTurn(turnId: string, options?: StreamTurnOptions): Promise<GuideTurn> {
    const safeId = encodeSegment(turnId, "turnId");
    let fullText = "";
    let lastEventId: string | null = null;
    let sawTerminal = false;

    for (let attempt = 0; attempt < 2 && !sawTerminal; attempt += 1) {
      const { token, epoch } = requireToken();
      let res: Response;
      try {
        res = await fetchImpl(`${apiOrigin}/apps/v1/member/guide/turns/${safeId}/events`, {
          method: "GET",
          credentials: "omit",
          headers: {
            authorization: `Bearer ${token}`,
            accept: "text/event-stream",
            ...(lastEventId ? { "last-event-id": lastEventId } : {}),
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        break;
      }

      if (res.status === 401 || res.status === 403) {
        await handleFailedMemberResponse(res, epoch);
      }
      // Legacy direct Convex origins or transient 5xx fall back cleanly to polling.
      if (!res.ok || !res.body) {
        if (res.status === 404 || res.status === 405 || res.status >= 500) break;
        throw await parsePolynetError(res);
      }

      try {
        const result = await parseSseStream(res.body, (raw) => {
          let parsedData: Record<string, unknown>;
          try {
            parsedData = JSON.parse(raw.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (raw.event === "delta" && typeof parsedData.delta === "string") {
            fullText += parsedData.delta;
            const ev: GuideStreamEvent = {
              event: "delta",
              id: raw.id,
              data: { turn_id: String(parsedData.turn_id ?? turnId), delta: parsedData.delta },
            };
            options?.onEvent?.(ev);
            options?.onDelta?.(parsedData.delta, fullText);
            return;
          }
          if (raw.event === "status") {
            const ev: GuideStreamEvent = {
              event: "status",
              id: raw.id,
              data: {
                turn_id: String(parsedData.turn_id ?? turnId),
                status: String(parsedData.status ?? "running"),
              },
            };
            options?.onEvent?.(ev);
            return;
          }
          if (raw.event === "approval_required") {
            sawTerminal = true;
            const approvalId =
              typeof parsedData.approval_id === "string" ? parsedData.approval_id : null;
            const ev: GuideStreamEvent = {
              event: "approval_required",
              id: raw.id,
              data: { turn_id: String(parsedData.turn_id ?? turnId), approval_id: approvalId },
            };
            options?.onEvent?.(ev);
            options?.onApprovalRequired?.(approvalId);
            return;
          }
          if (raw.event === "done") {
            sawTerminal = true;
            options?.onEvent?.({
              event: "done",
              id: raw.id,
              data: { turn_id: String(parsedData.turn_id ?? turnId) },
            });
            return;
          }
          if (raw.event === "error") {
            sawTerminal = true;
            options?.onEvent?.({
              event: "error",
              id: raw.id,
              data: {
                turn_id: String(parsedData.turn_id ?? turnId),
                code: String(parsedData.code ?? "guide_unavailable"),
                message: String(parsedData.message ?? "The Guide could not finish this turn."),
              },
            });
          }
        });
        if (result.lastEventId) lastEventId = result.lastEventId;
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        // One reconnect attempt with Last-Event-ID, then fallback to polling.
      }
    }

    if (sawTerminal) {
      const canonical = await memberGet<GuideTurn>(`/guide/turns/${safeId}`, options?.signal);
      if (canonical.status !== "queued" && canonical.status !== "running") {
        return canonical;
      }
    }
    return waitForTurn(turnId, options);
  }

  return {
    community,
    apiOrigin,
    discover,
    async ready(options) {
      let pub: PublicAppConfig;
      try {
        pub = await discover(options);
      } catch (err) {
        if (err instanceof PolynetError && err.status === 404) {
          return { status: "unconfigured", error: err };
        }
        return {
          status: "error",
          config: null,
          code: err instanceof PolynetError ? err.code : "discovery_failed",
          message: err instanceof Error ? err.message : "Could not load PolyNet configuration.",
        };
      }

      const cb = await handleCallback(options);
      if (cb.status === "denied") return { status: "denied", config: pub };
      if (cb.status === "error") {
        return { status: "error", config: pub, code: cb.code, message: cb.message };
      }

      if (!activeToken || !activeSession || activeSession.expiresAt <= Date.now()) {
        const stored = loadStoredSession();
        if (stored && stored.clientId === pub.client_id) {
          activeToken = stored.token;
          activeClientId = stored.clientId;
          activeSession = stored.session;
        } else {
          return { status: "guest", config: pub };
        }
      }

      // Live authority revalidation: never trust cached membership/grants alone.
      const checkEpoch = sessionEpoch;
      try {
        const liveMe = await memberGet<MemberMe>("/me", options?.signal);
        if (checkEpoch !== sessionEpoch || !activeToken || !activeSession) {
          return { status: "guest", config: pub };
        }
        const refreshed: PublicBrowserSession = {
          user: liveMe.user,
          access: liveMe.access,
          scopes: liveMe.scopes,
          expiresAt: activeSession.expiresAt,
        };
        activeSession = refreshed;
        saveStoredSession(activeToken, pub.client_id, refreshed);
        return {
          status: "member",
          config: pub,
          session: refreshed,
          me: liveMe,
          returnTo: cb.status === "signed_in" ? cb.returnTo : null,
          continuation: cb.status === "signed_in" ? cb.continuation : null,
          fromCallback: cb.status === "signed_in",
        };
      } catch (err) {
        if (err instanceof PolynetError && (err.status === 401 || err.code === "member_access_denied")) {
          return { status: "guest", config: pub };
        }
        return {
          status: "error",
          config: pub,
          code: err instanceof PolynetError ? err.code : "session_check_failed",
          message: err instanceof Error ? err.message : "Could not verify member session.",
        };
      }
    },
    async signIn(options) {
      const pub = await discover();
      const { codeVerifier, codeChallenge } = await createPkcePair();
      const state = randomBase64Url(32);
      const redirectUri = defaultRedirectUri();
      const scopes = options?.scopes ?? config.scopes ?? pub.scopes ?? DEFAULT_SCOPES;
      const webOrigin = config.webOrigin ?? pub.web_origin;
      const loc = getLocation();
      const returnTo = options?.returnTo ?? (loc ? cleanReturnToFromLocation(loc) : null);

      let continuation: unknown = undefined;
      if (options?.continuation !== undefined) {
        const serialized = JSON.stringify(options.continuation);
        if (serialized && serialized.length > MAX_CONTINUATION_BYTES) {
          throw new PolynetError({
            status: 400,
            code: "payload_too_large",
            message: "Sign-in continuation payload exceeds 32 KiB limit.",
          });
        }
        continuation = options.continuation;
      }

      const tx: StoredPkceTx = {
        state,
        codeVerifier,
        clientId: pub.client_id,
        redirectUri,
        returnTo,
        ...(continuation !== undefined ? { continuation } : {}),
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
    handleCallback,
    async signOut(options) {
      const token = activeToken;
      const clientId = activeClientId ?? discovered?.client_id ?? null;
      clearSession(false, true);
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
        // Session is already cleared locally.
      }
    },
    isSignedIn() {
      return Boolean(activeToken && activeSession && activeSession.expiresAt > Date.now());
    },
    getSession() {
      if (!activeToken || !activeSession || activeSession.expiresAt <= Date.now()) return null;
      return activeSession;
    },
    onAuthChange(listener) {
      authListeners.add(listener);
      return () => authListeners.delete(listener);
    },
    onSessionExpired(listener) {
      expiryListeners.add(listener);
      return () => expiryListeners.delete(listener);
    },
    me: (options) => memberGet<MemberMe>("/me", options?.signal),
    changes: {
      list: (options) => memberGet<MemberChangesPage>(`/changes${buildQuery(options)}`, options?.signal),
    },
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
      streamTurn,
      waitForTurn,
      approvals: (options) => memberGet<Page<GuideApproval>>(`/guide/approvals${buildQuery(options)}`, options?.signal),
      answerApproval: (approvalId, input, options) =>
        memberPost<GuideAnswer>(`/guide/approvals/${encodeSegment(approvalId, "approvalId")}/answer`, input, options),
    },
  };
}

export type MockBrowserClientOptions = {
  community?: string;
  signedIn?: boolean;
  user?: Partial<PublicBrowserUser>;
  channels?: MemberChannel[];
  guideReply?: string;
};

/**
 * Deterministic in-memory mock browser client for local previews and unit tests
 * when developing outside a registered PolyNet origin.
 */
export function createMockBrowserClient(options: MockBrowserClientOptions = {}): PolynetBrowserClient {
  const community = (options.community ?? "demo-world").trim().toLowerCase();
  const token = `pmem_${"1".repeat(64)}`;
  const user: PublicBrowserUser = {
    id: options.user?.id ?? "pusr_mock_member_000000000000000000",
    name: options.user?.name ?? "Demo Member",
    avatar_url: options.user?.avatar_url ?? null,
  };
  const channels: MemberChannel[] = options.channels ?? [
    {
      id: "ch_general",
      slug: "general",
      name: "General",
      description: "Main discussion",
      section: "shared",
      pod_slug: null,
      can_post: true,
      pinned_root_id: null,
      unread: false,
      latest_activity_at_ms: null,
    },
  ];
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k) { return store.get(k) ?? null; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    removeItem(k) { store.delete(k); },
    setItem(k, v) { store.set(k, v); },
  };
  if (options.signedIn !== false) {
    storage.setItem(
      `polynet.member.session.v1:${DEFAULT_API_ORIGIN}:${community}`,
      JSON.stringify({
        token,
        clientId: `app_mock_${community}`,
        session: {
          user,
          access: { allowed: true, tier: { key: "member", name: "Member" }, grants: ["community"] },
          scopes: [...DEFAULT_SCOPES],
          expiresAt: Date.now() + 4 * 60 * 60 * 1000,
        },
      }),
    );
  }
  const replyText = options.guideReply ?? "Welcome to the mock PolyNet world.";
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/apps/v1/public/config")) {
      return Response.json({
        client_id: `app_mock_${community}`,
        community: { slug: community, name: community },
        web_origin: DEFAULT_API_ORIGIN,
        scopes: [...DEFAULT_SCOPES],
        admission: {
          entry: "open",
          selling: false,
          plans: [],
          join_url: `${DEFAULT_API_ORIGIN}/c/${community}`,
        },
      });
    }
    if (url.endsWith("/apps/v1/member/me")) {
      return Response.json({
        user,
        community: { slug: community, name: community },
        access: { allowed: true, tier: { key: "member", name: "Member" }, grants: ["community"] },
        scopes: [...DEFAULT_SCOPES],
        guide: { available: true, name: "Guide" },
      });
    }
    if (url.includes("/apps/v1/member/changes")) {
      return Response.json({ items: [], next_cursor: "mock_cursor_1", has_more: false, reset_required: false });
    }
    if (url.includes("/apps/v1/member/channels")) {
      return Response.json({ items: channels, next_cursor: null, has_more: false });
    }
    if (url.endsWith("/apps/v1/member/guide/turns")) {
      return Response.json(
        { id: "gt_mock_1", status: "queued", message: null, approval_id: null, error: null, poll_after_ms: 100 },
        { status: 202 },
      );
    }
    if (url.endsWith("/apps/v1/member/guide/turns/gt_mock_1/events")) {
      return new Response(
        `id: 1\nevent: delta\ndata: ${JSON.stringify({ turn_id: "gt_mock_1", delta: replyText })}\n\nid: 2\nevent: done\ndata: ${JSON.stringify({ turn_id: "gt_mock_1" })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    }
    if (url.endsWith("/apps/v1/member/guide/turns/gt_mock_1")) {
      return Response.json({
        id: "gt_mock_1",
        status: "completed",
        message: { id: "msg_mock_1", role: "assistant", text: replyText, created_at: new Date().toISOString() },
        approval_id: null,
        error: null,
        poll_after_ms: null,
      });
    }
    if (url.endsWith("/apps/v1/oauth/revoke")) {
      return Response.json({});
    }
    return Response.json({ items: [], next_cursor: null, has_more: false });
  };
  return connect({
    community,
    apiOrigin: DEFAULT_API_ORIGIN,
    redirectUri: "http://127.0.0.1:5173/",
    fetch: mockFetch,
    storage,
  });
}
