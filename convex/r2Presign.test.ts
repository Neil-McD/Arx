import { describe, expect, test } from "vitest";
import {
  buildCallRecordingR2Location,
  resolveCallRecordingR2Key,
  signR2PresignedGetUrl,
} from "../shared/r2Presign";

describe("shared/r2Presign", () => {
  test("builds deterministic R2 prefix and resolves webhook file keys safely", () => {
    const loc = buildCallRecordingR2Location({
      communityId: "comm_123",
      eventId: "ev_456",
      occurrenceStartsAt: 1796407200000,
    });
    expect(loc).toEqual({
      path: "call-recordings/comm_123/ev_456/",
      fileName: "1796407200000.mp4",
      objectKey: "call-recordings/comm_123/ev_456/1796407200000.mp4",
    });

    expect(
      resolveCallRecordingR2Key({
        path: "call-recordings/comm_123/ev_456/",
        fileName: "1796407200000.mp4",
        fallbackKey: loc.objectKey,
      }),
    ).toBe("call-recordings/comm_123/ev_456/1796407200000.mp4");

    expect(
      resolveCallRecordingR2Key({
        path: "call-recordings/comm_123/ev_456",
        fileName: "call-recordings/comm_123/ev_456/rec-1.mp4",
        fallbackKey: loc.objectKey,
      }),
    ).toBe("call-recordings/comm_123/ev_456/rec-1.mp4");

    expect(
      resolveCallRecordingR2Key({
        path: null,
        fileName: "1796407200000_meeting-id_1796407201000.mp4",
        fallbackPath: loc.path,
        fallbackKey: loc.objectKey,
      }),
    ).toBe("call-recordings/comm_123/ev_456/1796407200000_meeting-id_1796407201000.mp4");

    expect(
      resolveCallRecordingR2Key({
        path: null,
        fileName: null,
        fallbackPath: loc.path,
        fallbackKey: loc.objectKey,
      }),
    ).toBe(loc.objectKey);
  });

  test("mints deterministic SigV4 presigned R2 GET URLs and rejects path traversal", async () => {
    const fixedDate = new Date("2026-12-01T18:00:00.000Z");
    const result = await signR2PresignedGetUrl({
      accountId: "acct123456",
      bucket: "polynet-call-recordings",
      key: "call-recordings/comm_1/ev_2/1796407200000.mp4",
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKey: "SECRET_TEST_VALUE",
      expiresSeconds: 900,
      nowDate: fixedDate,
    });

    const parsed = new URL(result.url);
    expect(parsed.origin).toBe("https://acct123456.r2.cloudflarestorage.com");
    expect(parsed.pathname).toBe(
      "/polynet-call-recordings/call-recordings/comm_1/ev_2/1796407200000.mp4",
    );
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBe(
      "AKIA_TEST_KEY/20261201/auto/s3/aws4_request",
    );
    expect(parsed.searchParams.get("X-Amz-Date")).toBe("20261201T180000Z");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(result.expiresAtMs).toBe(fixedDate.getTime() + 900_000);

    // Deterministic across identical inputs
    const repeat = await signR2PresignedGetUrl({
      accountId: "acct123456",
      bucket: "polynet-call-recordings",
      key: "call-recordings/comm_1/ev_2/1796407200000.mp4",
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKey: "SECRET_TEST_VALUE",
      expiresSeconds: 900,
      nowDate: fixedDate,
    });
    expect(repeat.url).toBe(result.url);

    // Rejects path traversal
    await expect(
      signR2PresignedGetUrl({
        accountId: "acct123456",
        bucket: "polynet-call-recordings",
        key: "call-recordings/../secret.mp4",
        accessKeyId: "AKIA_TEST_KEY",
        secretAccessKey: "SECRET_TEST_VALUE",
      }),
    ).rejects.toThrow("r2_presign_invalid_key");
  });
});
