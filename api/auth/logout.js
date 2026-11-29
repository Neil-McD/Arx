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
  const workosSessionId =
    sealedResult.status === "ok" ? extractJwtSessionId(sealedResult.session.at) : null;

  if (workosSessionId) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await callAuthBridgeJson("/runtime/auth_revoke_workos_session", {
        payload: { session_id: workosSessionId },
        signal: controller.signal,
      });
      const payload = response.ok || response.status === 401 ? await response.json() : null;
      // A session WorkOS reports as permanently invalid cannot authenticate again;
      // other unauthorized or transient responses remain unconfirmed so retry keeps the cookie.
      const sessionInvalid = response.status === 401 && payload?.code === "auth_session_invalid";
      if (!sessionInvalid && (!response.ok || payload?.ok !== true)) throw new Error("logout_unconfirmed");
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
