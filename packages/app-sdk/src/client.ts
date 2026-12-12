import type {
  IdentityGrant,
  MemberAccess,
  MemberGrant,
  MemberMe,
  MemberScope,
  RequestOptions,
} from "./contracts.ts";
import { parsePolynetError, PolynetError } from "./errors.ts";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  revokeMemberToken,
} from "./oauth.ts";

export type AppConfig = {
  appId: string;
  appSecret: string;
  apiOrigin: string;
  webOrigin?: string;
  fetch?: typeof fetch;
};

export interface MemberClient {
  me(options?: RequestOptions): Promise<MemberMe>;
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
  accessByEmail(email: string, options?: RequestOptions): Promise<MemberAccess>;
  member(memberToken: string): MemberClient;
}

const DEFAULT_WEB_ORIGIN = "https://www.polynet.ai";
const SAFE_RETRY_STATUSES = new Set([429, 502, 503, 504]);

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
    const backoffMs = Math.min(2_000, err.retryAfterMs ?? 200 * attempt);
    await sleep(backoffMs, params.signal);
  }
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
    async accessByEmail(email, options) {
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
      return {
        async me(options) {
          return await fetchJsonWithSafeReadRetry<MemberMe>({
            url: `${apiOrigin}/apps/v1/member/me`,
            headers,
            fetchImpl,
            signal: options?.signal,
          });
        },
      };
    },
  };
}
