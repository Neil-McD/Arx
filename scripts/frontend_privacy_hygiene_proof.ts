import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";

function readText(path: string | URL): string {
  return readFileSync(path, "utf8");
}

const mockEnv: EdgeEnv = {
  ASSETS: {
    fetch: async () =>
      new Response("<!doctype html><html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  },
};

const spaResponse = await handleEdgeRequest(new Request("https://www.polynet.ai/discover"), mockEnv);
assert.equal(
  spaResponse.headers.get("Content-Security-Policy"),
  "frame-ancestors 'self'",
  "expected Cloudflare edge CSP to restrict framing to same-origin",
);
assert.equal(
  spaResponse.headers.get("X-Frame-Options"),
  "SAMEORIGIN",
  "expected Cloudflare edge X-Frame-Options fallback to restrict framing to same-origin",
);
assert.equal(
  spaResponse.headers.get("Strict-Transport-Security"),
  "max-age=63072000",
  "expected Cloudflare edge HSTS header on every response",
);

const oauthResponse = await handleEdgeRequest(
  new Request("https://www.polynet.ai/oauth/authorize"),
  mockEnv,
);
assert.equal(
  oauthResponse.headers.get("Content-Security-Policy"),
  "frame-ancestors 'none'",
  "expected strict no-frame CSP on /oauth/authorize",
);
assert.equal(
  oauthResponse.headers.get("X-Frame-Options"),
  "DENY",
  "expected X-Frame-Options DENY on /oauth/authorize",
);
assert.equal(
  oauthResponse.headers.get("Referrer-Policy"),
  "no-referrer",
  "expected Referrer-Policy no-referrer on /oauth/authorize",
);

const appSource = readText(new URL("../apps/web/src/App.tsx", import.meta.url));

for (const retiredGuestMarker of [
  "polynet_guest_thread_v1",
  "arx_guest_thread_v1",
  "GuestThreadStorageV1",
  "loadGuestThreadStorage",
  "storeGuestThreadStorage",
  "guestStoredToThreadMessages",
  "setGuestInferenceIssueById",
  "useWebGuestThreadLifecycle",
]) {
  assert.ok(
    !appSource.includes(retiredGuestMarker),
    `expected deleted guest conversation storage marker to remain absent: ${retiredGuestMarker}`,
  );
}

console.log("PASS: frontend privacy hygiene and guest conversation-storage absence are enforced");
