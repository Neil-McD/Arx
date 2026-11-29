import { callAuthBridgeJson, isSameOriginPost, readResponseError } from "./_bridge.js";
import {
  clearAuthSessionCookie,
  extractSealedSessionFromProviderPayload,
  readSealedAuthSession,
  setSealedAuthSessionCookie,
  toClientSessionPayload,
} from "./_cookies.js";

// Keep above the client's 90s proactive lead window so scheduled auto-refreshes
// actually rotate the token while cross-tab freshly rotated (~300s) tokens still short-circuit.
const REFRESH_FRESH_THRESHOLD_SEC = 120;
const UPSTREAM_REFRESH_TIMEOUT_MS = 8_000;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  let raw;
  try {
    raw = req.body;
  } catch {
    return null;
  }
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) {
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" ? raw : null;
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

  if (req.method !== "POST") {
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

  if (sealedResult.status === "misconfigured") {
    sendJson(res, 503, { ok: false, error: "Auth session secret is not configured." });
    return;
  }

  if (sealedResult.status !== "ok") {
    clearAuthSessionCookie(res, req);
    sendJson(res, 401, { ok: false, error: "Missing auth session." });
    return;
  }

  const current = sealedResult.session;
  const body = readJsonBody(req);
  const forceRefresh = body?.force_refresh === true;

  // Routine refresh when another tab already updated the cookie (or token still has >120s left):
  // return directly without calling WorkOS or Convex.
  if (!forceRefresh && current.exp > nowSec + REFRESH_FRESH_THRESHOLD_SEC) {
    sendJson(res, 200, {
      ok: true,
      session: toClientSessionPayload(current, nowMs),
    });
    return;
  }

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
      });
      return;
    }

    if (response.status === 401) {
      const code = await readErrorCode(response);
      // Only clear the user's cookie on an explicitly invalid user session;
      // bridge secret drift (auth_bridge_unauthorized) or proxy 401s must preserve the cookie.
      if (code === "auth_session_invalid") {
        clearAuthSessionCookie(res, req);
        sendJson(res, 401, { ok: false, error: await readResponseError(response) });
        return;
      }
      sendJson(res, 503, { ok: false, error: await readResponseError(response) });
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
