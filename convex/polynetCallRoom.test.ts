import { describe, expect, test } from "vitest";
import {
  estimateRealtimeKitCallCostUsd,
  evaluateCallRoomJoinWindow,
  formatRealtimeKitTranscript,
  isAllowedRealtimeKitDownloadUrl,
  resolveCallRoomPlanLimits,
  verifyRealtimeKitWebhookSignature,
} from "../shared/polynetCallRoom";
import { extractPemKeysFromWellKnown } from "./httpCallWebhooks";

function arrayBufferToPem(spki: ArrayBuffer): string {
  const base64 = Buffer.from(spki).toString("base64");
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}

describe("shared/polynetCallRoom", () => {
  test("enforces Guide (25/5k) vs Chief of Staff (100/25k) vs Free plan limits", () => {
    const free = resolveCallRoomPlanLimits("free");
    expect(free.allowed).toBe(false);
    expect(free.maxParticipants).toBe(0);

    const guide = resolveCallRoomPlanLimits("guide");
    expect(guide.allowed).toBe(true);
    expect(guide.maxParticipants).toBe(25);
    expect(guide.monthlyParticipantMinutes).toBe(5_000);
    expect(guide.autoTranscribe).toBe(false);
    expect(guide.autoRecord).toBe(false);

    const cos = resolveCallRoomPlanLimits("chief_of_staff");
    expect(cos.allowed).toBe(true);
    expect(cos.maxParticipants).toBe(100);
    expect(cos.monthlyParticipantMinutes).toBe(25_000);
    expect(cos.autoTranscribe).toBe(true);
    expect(cos.autoRecord).toBe(true);
  });

  test("enforces member join window while allowing hosts early access and anyone when live", () => {
    const start = Date.parse("2026-12-04T18:00:00Z");
    const end = Date.parse("2026-12-04T19:00:00Z");

    // 30 min early: blocked for member, allowed for host
    expect(
      evaluateCallRoomJoinWindow({
        nowMs: start - 30 * 60_000,
        startsAtMs: start,
        endsAtMs: end,
        isHost: false,
        roomStatus: "idle",
      }),
    ).toEqual({ ok: false, reason: "too_early" });

    expect(
      evaluateCallRoomJoinWindow({
        nowMs: start - 30 * 60_000,
        startsAtMs: start,
        endsAtMs: end,
        isHost: true,
        roomStatus: "idle",
      }),
    ).toEqual({ ok: true });

    // Even 30 min early: allowed for member once host makes room live
    expect(
      evaluateCallRoomJoinWindow({
        nowMs: start - 30 * 60_000,
        startsAtMs: start,
        endsAtMs: end,
        isHost: false,
        roomStatus: "live",
      }),
    ).toEqual({ ok: true });

    // 10 min early: allowed for member
    expect(
      evaluateCallRoomJoinWindow({
        nowMs: start - 10 * 60_000,
        startsAtMs: start,
        endsAtMs: end,
        isHost: false,
        roomStatus: "idle",
      }),
    ).toEqual({ ok: true });

    // 2 hours after end: ended for member
    expect(
      evaluateCallRoomJoinWindow({
        nowMs: end + 2 * 60 * 60_000,
        startsAtMs: start,
        endsAtMs: end,
        isHost: false,
        roomStatus: "ended",
      }),
    ).toEqual({ ok: false, reason: "ended" });
  });

  test("validates RealtimeKit presigned download URL allowlist (SSRF protection)", () => {
    expect(
      isAllowedRealtimeKitDownloadUrl(
        "https://pub-1234.r2.dev/realtime-kit/transcripts/abc-transcript.json",
      ),
    ).toBe(true);
    expect(
      isAllowedRealtimeKitDownloadUrl("https://api.realtime.cloudflare.com/transcripts/123.json"),
    ).toBe(true);
    expect(
      isAllowedRealtimeKitDownloadUrl("http://pub-1234.r2.dev/realtime-kit/transcript.json"),
    ).toBe(false);
    expect(isAllowedRealtimeKitDownloadUrl("https://127.0.0.1/secret")).toBe(false);
    expect(isAllowedRealtimeKitDownloadUrl("https://evil.example.com/transcript.json")).toBe(false);
    expect(isAllowedRealtimeKitDownloadUrl("https://user:pass@pub-1234.r2.dev/t.json")).toBe(false);
  });

  test("formats JSON array and NDJSON RealtimeKit transcripts into merged speaker lines", () => {
    const jsonArray = JSON.stringify([
      { name: "Neil", transcript: "Welcome everyone.", timestamp: 1000, isPartialTranscript: false },
      { name: "Neil", transcript: "Let's review Friday's launch.", timestamp: 2000 },
      { name: "Rashid", transcript: "Partial ignored", timestamp: 2500, isPartialTranscript: true },
      { name: "Rashid", transcript: "Sounds good, onboarding checks are live.", timestamp: 3000 },
    ]);
    expect(formatRealtimeKitTranscript(jsonArray)).toBe(
      "Neil: Welcome everyone. Let's review Friday's launch.\nRashid: Sounds good, onboarding checks are live.",
    );

    const ndjson = [
      JSON.stringify({ name: "Maya", transcript: "First point.", timestamp: 1 }),
      JSON.stringify({ name: "Alex", transcript: "Second point.", timestamp: 2 }),
    ].join("\n");
    expect(formatRealtimeKitTranscript(ndjson)).toBe("Maya: First point.\nAlex: Second point.");

    // Real Cloudflare RealtimeKit JSON shape (sentence + peerData.displayName)
    const liveJson = JSON.stringify([
      { sentence: "Welcome everyone.", startTime: 100.5, peerData: { displayName: "Neil Host" } },
      { sentence: "Glad to be here.", startTime: 105.2, peerData: { displayName: "Rashid" } },
    ]);
    expect(formatRealtimeKitTranscript(liveJson)).toBe(
      "Neil Host: Welcome everyone.\nRashid: Glad to be here.",
    );

    // Real Cloudflare RealtimeKit CSV webhook transcript format
    const liveCsv = [
      '"1796227862.494","peer1","user1","cpi1","Neil Host","Welcome to Friday call."',
      '"1796227868.514","peer1","user1","cpi1","Neil Host","Let us ship it."',
    ].join("\n");
    expect(formatRealtimeKitTranscript(liveCsv)).toBe(
      "Neil Host: Welcome to Friday call. Let us ship it.",
    );
  });

  test("verifies real RSA-SHA256 rtk-signature webhook headers and rejects tampering", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const spki = await crypto.subtle.exportKey("spki", keyPair.publicKey);
    const pem = arrayBufferToPem(spki);

    const rawBody = JSON.stringify({ event: "meeting.ended", meeting: { id: "m_123" } });
    const sigBuf = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(rawBody),
    );
    const sigBase64 = Buffer.from(sigBuf).toString("base64");

    expect(
      await verifyRealtimeKitWebhookSignature({
        rawBody,
        signatureBase64: sigBase64,
        publicKeyPem: pem,
      }),
    ).toBe(true);

    expect(
      await verifyRealtimeKitWebhookSignature({
        rawBody: rawBody.replace("m_123", "m_999"),
        signatureBase64: sigBase64,
        publicKeyPem: pem,
      }),
    ).toBe(false);

    expect(
      await verifyRealtimeKitWebhookSignature({
        rawBody,
        signatureBase64: "not-a-valid-signature",
        publicKeyPem: pem,
      }),
    ).toBe(false);
  });

  test("estimates RealtimeKit video + Whisper cost cleanly", () => {
    const est = estimateRealtimeKitCallCostUsd({
      durationSeconds: 3600,
      participantCount: 10,
      transcribed: true,
    });
    expect(est.participantMinutes).toBe(600);
    // 600 * 0.002 = $1.20 video + ~$0.03078 whisper
    expect(est.totalUsd).toBeGreaterThan(1.22);
    expect(est.totalUsd).toBeLessThan(1.25);
  });

  test("extracts Cloudflare RealtimeKit PEM key from nested data.publicKey well-known envelope", () => {
    const samplePem = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----";
    expect(
      extractPemKeysFromWellKnown({
        success: true,
        data: { publicKey: samplePem },
      }),
    ).toEqual([samplePem]);
  });
});
