import { callAuthBridgeJson, isSameOriginPost, readResponseError } from "./_bridge.js";
import {
  clearAuthSessionCookie,
  extractSealedSessionFromProviderPayload,
  readSealedAuthSession,
  setSealedAuthSessionCookie,
  toClientSessionPayload,
} from "./_cookies.js";

const BOOTSTRAP_FRESH_THRESHOLD_SEC = 60;
const IDLE_TOUCH_INTERVAL_MS = 15 * 60 * 1000;
const UPSTREAM_REFRESH_TIMEOUT_MS = 8_000;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readErrorCode(response) {
  try {
    const json = await response.clone().json();
    return typeof json?.code === "string" ? json.code.trim() : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== "GET") {
    sendJson(res, 405, { ok: false, error: "Method not allowed." });
    return;
  }

  if (!isSameOriginPost(req, { rejectNavigate: true })) {
    sendJson(res, 403, { ok: false, error: "Origin mismatch." });
    return;
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sealedResult = readSealedAuthSession(req, nowMs);

  if (sealedResult.status === "missing") {
    sendJson(res, 200, {
      ok: true,
      session: null,
      trace: {
        bootstrap_path: "missing_cookie",
      },
    });
    return;
  }

  if (sealedResult.status === "misconfigured") {
    sendJson(res, 503, {
      ok: false,
      error: "Auth session secret is not configured.",
    });
    return;
  }

  if (sealedResult.status !== "ok") {
    clearAuthSessionCookie(res, req);
    sendJson(res, 200, {
      ok: true,
      session: null,
      trace: {
        bootstrap_path: "cleared_invalid_session",
      },
    });
    return;
  }

  const current = sealedResult.session;
  // Fast path: access token is still fresh — serve directly from the sealed cookie
  // with zero calls to WorkOS or Convex.
  if (current.exp > nowSec + BOOTSTRAP_FRESH_THRESHOLD_SEC) {
    if (nowMs - current.lu >= IDLE_TOUCH_INTERVAL_MS) {
      try {
        setSealedAuthSessionCookie(res, req, { ...current, lu: nowMs });
      } catch {
        // Keep serving the valid token even if touching lu fails.
      }
    }
    sendJson(res, 200, {
      ok: true,
      session: toClientSessionPayload(current, nowMs),
      trace: {
        bootstrap_path: "sealed_cookie_fresh",
      },
    });
    return;
  }

  // Access token is expired or within 60s of expiry — refresh directly with WorkOS.
  const startedAtMs = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_REFRESH_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await callAuthBridgeJson("/runtime/auth_refresh_workos_token", {
        payload: { refresh_token: current.rt },
        signal: controller.signal,
      });
    } catch (error) {
      sendJson(res, 503, {
        ok: false,
        error: error instanceof Error ? error.message : "Auth refresh is unavailable.",
      });
      return;
    }

    const upstreamRefreshMs = Math.max(0, Date.now() - startedAtMs);

    if (response.ok) {
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      const refreshed = extractSealedSessionFromProviderPayload(payload, {
        fallback: current,
        nowMs: Date.now(),
      });
      if (!refreshed) {
        sendJson(res, 503, {
          ok: false,
          error: "Auth refresh returned an incomplete session.",
        });
        return;
      }
      try {
        setSealedAuthSessionCookie(res, req, refreshed);
      } catch {
        sendJson(res, 503, {
          ok: false,
          error: "Unable to persist refreshed auth session.",
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        session: toClientSessionPayload(refreshed),
        trace: {
          bootstrap_path: "sealed_cookie_refreshed",
          upstream_refresh_ms: upstreamRefreshMs,
        },
      });
      return;
    }

    if (response.status === 401) {
      const code = await readErrorCode(response);
      // Only clear the user's cookie on an explicitly invalid user session;
      // bridge secret drift (auth_bridge_unauthorized) or proxy 401s must preserve the cookie.
      if (code === "auth_session_invalid") {
        clearAuthSessionCookie(res, req);
        sendJson(res, 200, {
          ok: true,
          session: null,
          trace: {
            bootstrap_path: "cleared_invalid_session",
          },
        });
        return;
      }
      sendJson(res, 503, {
        ok: false,
        error: await readResponseError(response),
      });
      return;
    }

    sendJson(res, 503, {
      ok: false,
      error: await readResponseError(response),
    });
  } finally {
    clearTimeout(timeout);
  }
}
