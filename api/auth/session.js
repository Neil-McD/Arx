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

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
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

  if (!isSameOriginPost(req)) {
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
      setSealedAuthSessionCookie(res, req, { ...current, lu: nowMs });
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
  let response;
  try {
    response = await callAuthBridgeJson("/runtime/auth_refresh_workos_token", {
      payload: { refresh_token: current.rt },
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
    setSealedAuthSessionCookie(res, req, refreshed);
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
}
