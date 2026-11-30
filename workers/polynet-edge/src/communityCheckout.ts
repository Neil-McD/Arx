import { readConvexRuntimeUrl } from "./bridge";
import { readEnv, type EdgeEnv } from "./env";

const encoder = new TextEncoder();

export function visitorAddress(headers: Headers): string {
  const cfIp = (headers.get("cf-connecting-ip") ?? "").trim();
  if (cfIp) return cfIp;
  const real = (headers.get("x-real-ip") ?? "").trim();
  if (real) return real;
  return (headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
}

export async function visitorHash(address: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`landing-visitor:${address}`)),
  );
  return Array.from(sig, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function handleCommunityCheckout(
  request: Request,
  env: EdgeEnv,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, code: "method_not_allowed" });
  }
  const secret = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
  const base = readConvexRuntimeUrl(env);
  if (!secret || !base) {
    return jsonResponse(503, { ok: false, code: "join_unavailable" });
  }
  const body = await readJsonBody(request);
  const address = visitorAddress(request.headers);
  if (!address) {
    return jsonResponse(400, { ok: false, code: "invalid_request" });
  }

  const rawAttribution =
    body?.distributionAttribution &&
    typeof body.distributionAttribution === "object" &&
    !Array.isArray(body.distributionAttribution)
      ? (body.distributionAttribution as Record<string, unknown>)
      : null;

  try {
    const upstream = await fetch(`${base}/runtime/landing/guest-checkout`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-arx-auth-bridge-secret": secret,
      },
      body: JSON.stringify({
        communitySlug: body?.communitySlug,
        billingPeriod: body?.billingPeriod,
        plan: body?.plan ?? null,
        appId: typeof body?.appId === "string" ? body.appId : null,
        ...(rawAttribution
          ? {
              distributionAttribution: {
                ...(typeof rawAttribution.anonymousId === "string"
                  ? { anonymousId: rawAttribution.anonymousId }
                  : {}),
                ...(typeof rawAttribution.clickId === "string"
                  ? { clickId: rawAttribution.clickId }
                  : {}),
                ...(typeof rawAttribution.utmSource === "string"
                  ? { utmSource: rawAttribution.utmSource }
                  : {}),
                ...(typeof rawAttribution.utmMedium === "string"
                  ? { utmMedium: rawAttribution.utmMedium }
                  : {}),
                ...(typeof rawAttribution.utmCampaign === "string"
                  ? { utmCampaign: rawAttribution.utmCampaign }
                  : {}),
                ...(typeof rawAttribution.utmContent === "string"
                  ? { utmContent: rawAttribution.utmContent }
                  : {}),
                ...(typeof rawAttribution.referrerHost === "string"
                  ? { referrerHost: rawAttribution.referrerHost }
                  : {}),
                ...(typeof rawAttribution.referralCode === "string"
                  ? { referralCode: rawAttribution.referralCode }
                  : {}),
              },
            }
          : {}),
        visitorHash: await visitorHash(address, secret),
      }),
    });
    const payload = await upstream
      .json()
      .catch(() => ({ ok: false, code: "join_unavailable" }));
    return jsonResponse(upstream.status, payload);
  } catch {
    return jsonResponse(502, { ok: false, code: "join_unavailable" });
  }
}
