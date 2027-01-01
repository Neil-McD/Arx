import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { DesktopSignInRows } from "../apps/web/src/components/WebAccountSettingsSection";
import { MacInboxConsentCard } from "../apps/web/src/components/WebMacInboxAuthorizePage";
import type { MacInboxConsent } from "../shared/cloudConnectedAppsGateway";
import { isMacInboxAuthorize, parseMacInboxAuthorize } from "../shared/macInbox";
import { buildSetupReturnUrl, sanitizeOAuthAuthorizeReturnPath } from "../shared/webAppRouteState";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";

afterEach(() => { vi.unstubAllGlobals(); });

const request = {
  response_type: "code", client_id: "polynet-mac-inbox", redirect_uri: "http://127.0.0.1:47615/connected",
  code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "s".repeat(32), scope: "inbox",
  access_type: "offline", prompt: "consent",
};
const search = (changes: Record<string, string> = {}, extra = "") => "?" + new URLSearchParams({ ...request, ...changes }) + extra;

test("only the exact Mac request is accepted, and login and setup return to it unchanged", () => {
  const parsed = { codeChallenge: request.code_challenge, state: request.state };
  expect(parseMacInboxAuthorize(search())).toEqual(parsed);
  // Polynet's own login reports a failed attempt this way.
  expect(parseMacInboxAuthorize(search({}, "&error=x&error_description=y"))).toEqual(parsed);
  const path = "/oauth/authorize" + search();
  expect(sanitizeOAuthAuthorizeReturnPath(path)).toBe(path);
  expect(buildSetupReturnUrl({ kind: "oauth", path })).toBe(path);
  // Asking to send first messages is the one optional part, and exact too.
  const start = search({ start: "1" });
  expect(parseMacInboxAuthorize(start)).toEqual({ ...parsed, start: true });
  expect(sanitizeOAuthAuthorizeReturnPath("/oauth/authorize" + start)).toBe("/oauth/authorize" + start);
  const bad = [
    ...["", "0", "true", "1 "].map(value => search({ start: value })), search({ start: "1" }, "&start=1"),
    search({ start: "1" }, "&desktop_members=1"), search({ Start: "1" }),
    ...Object.keys(request).map(name => search({ [name]: "" })),
    search({ redirect_uri: "http://127.0.0.1:47615/" }), search({ redirect_uri: "http://localhost:47615/connected" }),
    search({ redirect_uri: "https://evil.example/connected" }), search({ scope: "inbox member:read" }), search({ prompt: "none" }),
    search({ code_challenge: "c".repeat(44) }), search({ state: "s".repeat(31) }), search({ state: "s".repeat(31) + "%" }),
    search({}, "&scope=inbox"), search({}, "&client_id=app_0123456789abcdef0123"), search({}, "&desktop_posting=1"),
  ];
  for (const query of bad) {
    expect(parseMacInboxAuthorize(query), query).toBeNull();
    if (new URLSearchParams(query).get("client_id") === request.client_id) {
      // Still this page, so it can never fall through to the general flow.
      expect(isMacInboxAuthorize(query)).toBe(true);
      expect(sanitizeOAuthAuthorizeReturnPath("/oauth/authorize" + query), query).toBeNull();
    }
  }
  expect(isMacInboxAuthorize("?client_id=app_0123456789abcdef0123")).toBe(false);
});

test("consent names the person and everything it covers before offering a choice", () => {
  const card = (consent: Partial<MacInboxConsent> = {}, busy = false, start?: boolean) => renderToStaticMarkup(createElement(MacInboxConsentCard, {
    consent: { name: "Sam Synthetic", email: "sam@example.com", email_verified: true, setup_required: false, ...consent },
    busy, start, error: null, onAllow() {}, onCancel() {}, onFinishSetup() {},
  }));
  const ready = card();
  for (const text of ["Sam Synthetic", "sam@example.com", "whole Polynet account", "save a copy of all your direct messages", "from every community",
    "Mark messages as read", "Reply as you", "written offline", "stay on the Mac after access ends", "Allow for 30 days", "Allow for 4 hours only", "Cancel"]) {
    expect(ready).toContain(text);
  }
  expect(ready).not.toContain("first message");
  const starting = card({}, false, true);
  for (const text of ["Reply as you", "Send the first message as you to community members you’re allowed to message", "until you press Send"]) {
    expect(starting).toContain(text);
  }
  expect(starting).not.toContain("checkbox");
  expect(card({}, true).match(/disabled/g)).toHaveLength(3);
  for (const state of [card({ email_verified: false }), card({ setup_required: true })]) {
    expect(state).not.toContain("Allow for");
    expect(state).toContain("Cancel");
  }
  expect(card({ setup_required: true })).toContain("Finish setup");
});

test("Settings lists the account sign-in apart from each community and can stop either", () => {
  const view = (props: Partial<Parameters<typeof DesktopSignInRows>[0]>) => renderToStaticMarkup(createElement(DesktopSignInRows, {
    rows: [], inboxes: [], busy: null, error: false, onEndApp() {}, onEndInbox() {}, onRetry() {}, ...props,
  }));
  expect(view({})).toBe("");
  const inboxes = [{ id: "grant", createdAt: 1, expiresAt: 2 }];
  const only = view({ inboxes });
  expect(only).toContain("Your messages");
  expect(only).toContain("Sign out messages");
  expect(only).not.toContain("message members first");
  expect(view({ inboxes: [{ ...inboxes[0], start: true }] })).toContain("message members first");
  const both = view({ inboxes, rows: [{ id: "s", app: "PolyNet for Mac", community: "Run Club", createdAt: 1, expiresAt: 2, posting: true }], error: true });
  for (const text of ["Your messages", "PolyNet for Mac · Run Club", "Sign out Mac", "Retry"]) expect(both).toContain(text);
  expect(view({ inboxes, busy: "grant" })).toContain("Stopping…");
});

const env = (more: Partial<EdgeEnv> = {}): EdgeEnv => ({ VITE_CONVEX_SITE_URL: "https://synthetic.convex.site", ARX_AUTH_BRIDGE_SECRET: "secret", ...more });
const token = "pinb_" + "a".repeat(64);
const ask = (path: string, init: RequestInit = {}, more: Partial<EdgeEnv> = {}) => handleEdgeRequest(new Request("https://www.polynet.ai" + path, {
  ...init, headers: { origin: "http://127.0.0.1:47615", authorization: "Bearer " + token, cookie: "session=private", "x-arx-auth-bridge-secret": "forged", ...init.headers },
}), env(more));
const outcome = async (response: Response) => [response.status, await response.json()];

test("the edge forwards exactly the Inbox routes with its own attestation and nothing extra", async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 201, headers: {
    "content-type": "application/json", "access-control-allow-origin": "*", "set-cookie": "a=b", "retry-after": "9" } }));
  vi.stubGlobal("fetch", upstream);
  const base = "/apps/v1/inbox/";
  const routes = [["POST", "token"], ["POST", "revoke"], ["POST", "match"], ["POST", "contact"], ["POST", "start"], ["GET", "conversations?limit=40"],
    ["GET", "conversations/abc_-1/messages?after_seq=2"], ["POST", "conversations/abc/read"], ["POST", "conversations/abc/reply"]];
  for (const [method, path] of routes) {
    const response = await ask(base + path, { method, ...(method === "POST" ? { body: "{\"a\":1}" } : {}) });
    expect(response.status).toBe(201);
    expect(Object.fromEntries(response.headers)).toEqual({ "content-type": "application/json", "cache-control": "private, no-store",
      "retry-after": "9", "strict-transport-security": expect.any(String) });
    const [url, init] = upstream.mock.lastCall!;
    expect(url).toBe("https://synthetic.convex.site" + base + path);
    expect(init.body).toBe(method === "POST" ? "{\"a\":1}" : undefined);
    const sent = init.headers as Headers;
    expect(sent.get("x-arx-auth-bridge-secret")).toBe("secret");
    expect(sent.get("origin")).toBe("http://127.0.0.1:47615");
    expect(sent.has("cookie")).toBe(false);
  }
  upstream.mockClear();
  expect(await outcome(await ask(base + "conversations/abc/reply", { method: "POST", body: "x".repeat(32_001) })))
    .toEqual([400, { error: { code: "invalid_request" } }]);
  for (const path of ["", "me", "conversations/", "conversations/a%2Fb/messages", "conversations/abc", "conversations/abc/messages/1", "conversations/abc/typing", "token/", "start/abc"]) {
    expect(await outcome(await ask(base + path)), path).toEqual([404, { error: { code: "not_found" } }]);
  }
  for (const [method, path] of [["GET", "token"], ["GET", "start"], ["POST", "conversations"], ["DELETE", "conversations/abc/read"], ["OPTIONS", "token"], ["HEAD", "conversations"]]) {
    const response = await ask(base + path, { method });
    expect(response.status, method + path).toBe(405);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
  }
  expect(upstream).not.toHaveBeenCalled();
});

test("the edge limits by address and token, and fails closed without CORS, redirects or detail", async () => {
  const upstream = vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", upstream);
  const path = "/apps/v1/inbox/conversations";
  const keys: string[] = [];
  const limiter = (success: boolean) => ({ async limit({ key }: { key: string }) { keys.push(key); return { success }; } });
  for (const limits of [{ CONNECTED_APP_IP_LIMITER: limiter(false) }, { CONNECTED_APP_TOKEN_LIMITER: limiter(false) }]) {
    const response = await ask(path, {}, limits);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(await outcome(response)).toEqual([429, { error: { code: "rate_limited" } }]);
  }
  expect(keys).toEqual(["ip:unknown", expect.stringMatching(/^inbox:[a-f0-9]{64}$/)]);
  expect(keys.join()).not.toContain(token);
  const unavailable = [503, { error: { code: "service_unavailable" } }];
  expect(await outcome(await ask(path, {}, { ARX_AUTH_BRIDGE_SECRET: "" }))).toEqual(unavailable);
  expect(upstream).not.toHaveBeenCalled();
  for (const reply of [
    async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    async () => new Response("<h1>Error</h1>", { status: 500, headers: { "content-type": "text/html" } }),
    async () => { throw new Error("private detail"); },
  ]) {
    vi.stubGlobal("fetch", reply);
    const response = await ask(path);
    expect(response.headers.has("location")).toBe(false);
    expect(await outcome(response)).toEqual(unavailable);
  }
});
