import { callAuthBridgeJson, isSameOriginPost, readResponseError } from "./_bridge.js";
import {
  clearAuthSessionCookie,
  extractSealedSessionFromProviderPayload,
  readSealedAuthSession,
  setSealedAuthSessionCookie,
  toClientSessionPayload,
} from "./_cookies.js";

const REFRESH_FRESH_THRESHOLD_SEC = 90;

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
  if (sealedResult.status !== "ok") {
    clearAuthSessionCookie(res, req);
    sendJson(res, 401, { ok: false, error: "Missing auth session." });
    return;
  }

  const current = sealedResult.session;
  const body = readJsonBody(req);
  const forceRefresh = body?.force_refresh === true;

  // Routine refresh when another tab already updated the cookie (or token still has >90s left):
  // return directly without calling WorkOS or Convex.
  if (!forceRefresh && current.exp > nowSec + REFRESH_FRESH_THRESHOLD_SEC) {
    sendJson(res, 200, {
      ok: true,
      session: toClientSessionPayload(current, nowMs),
    });
    return;
  }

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
    });
    return;
  }

  if (response.status === 401) {
    clearAuthSessionCookie(res, req);
    sendJson(res, 401, { ok: false, error: await readResponseError(response) });
    return;
  }

  sendJson(res, 503, {
    ok: false,
    error: await readResponseError(response),
  });
}
