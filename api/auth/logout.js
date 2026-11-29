import { callAuthBridgeJson, isSameOriginPost } from "./_bridge.js";
import {
  clearAuthSessionCookie,
  extractJwtSessionId,
  readSealedAuthSession,
} from "./_cookies.js";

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

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "Method not allowed." });
    return;
  }

  if (!isSameOriginPost(req)) {
    sendJson(res, 403, { ok: false, error: "Origin mismatch." });
    return;
  }

  const sealedResult = readSealedAuthSession(req);
  if (sealedResult.status === "misconfigured") {
    sendJson(res, 503, {
      ok: false,
      error: "logout_unconfirmed",
      message: "Sign out couldn't be confirmed. Try again.",
    });
    return;
  }

  // Revoke both active AND locally-expired sealed sessions upstream at WorkOS,
  // and during Release 1 also revoke legacy opaque session-ID cookies via the legacy bridge.
  let revokeRoute = null;
  let revokePayload = null;
  if (sealedResult.status === "ok" || sealedResult.status === "expired") {
    const workosSessionId = extractJwtSessionId(sealedResult.session?.at);
    if (workosSessionId) {
      revokeRoute = "/runtime/auth_revoke_workos_session";
      revokePayload = { session_id: workosSessionId };
    }
  } else if (sealedResult.status === "legacy_or_invalid" && sealedResult.rawValue) {
    revokeRoute = "/runtime/auth_bridge_session_logout";
    revokePayload = { session_id: sealedResult.rawValue };
  }

  if (revokeRoute && revokePayload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await callAuthBridgeJson(revokeRoute, {
        payload: revokePayload,
        signal: controller.signal,
      });
      const payload = response.ok || response.status === 401 ? await response.json() : null;
      // A session reported as permanently invalid cannot authenticate again;
      // unconfirmed revocation (including revoked: false, 503, or auth_bridge_unauthorized)
      // keeps the cookie intact so retry succeeds idempotently.
      const sessionInvalid = response.status === 401 && payload?.code === "auth_session_invalid";
      const confirmedOk = response.ok && payload?.ok === true && payload?.revoked !== false;
      if (!sessionInvalid && !confirmedOk) throw new Error("logout_unconfirmed");
    } catch {
      sendJson(res, 503, {
        ok: false,
        error: "logout_unconfirmed",
        message: "Sign out couldn't be confirmed. Try again.",
      });
      return;
    } finally {
      clearTimeout(timeout);
    }
  }

  clearAuthSessionCookie(res, req);
  sendJson(res, 200, { ok: true });
}
