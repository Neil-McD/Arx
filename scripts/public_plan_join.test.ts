import { afterEach, expect, test, vi } from "vitest";
import { DESKTOP_CALLBACK } from "../shared/connectedAppMemberScopes";
import { canceledPlanReturn, pendingAuthorization, planAuthorizationPath, rememberAuthorization } from "../shared/publicPlanJoin";
import { OAUTH_JOIN_RETURN_STORAGE_KEY } from "../shared/webAppRouteState";

const app = "app_" + "e".repeat(20);
const callback = "https://join.example.com/welcome";
const fields = {
  response_type: "code", client_id: app, redirect_uri: callback, code_challenge: "a".repeat(43),
  code_challenge_method: "S256", state: "b".repeat(43), scope: "member:read",
};
const hash = (changes = {}) => "#polynet-join?" + new URLSearchParams({ ...fields, ...changes });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("only an exact public request for the registered website resumes local consent", () => {
  const path = planAuthorizationPath(hash(), app, [callback]);
  expect(path).toBe("/oauth/authorize?" + new URLSearchParams(fields));
  for (const fragment of [
    hash({ client_id: app + " " }), hash({ response_type: "token" }), hash({ state: "" }),
    hash({ redirect_uri: callback + "/unregistered" }), hash({ code_challenge_method: "plain" }),
    hash({ scope: "guide:chat" }), hash({ scope: "member:read admin:write" }),
    hash({ code_challenge: "" }), hash({ returnTo: "https://other.example" }),
    hash() + "&state=second", hash() + "&redirect_uri=" + encodeURIComponent(callback), "#anything-else",
  ]) expect(planAuthorizationPath(fragment, app, [callback])).toBeNull();
  expect(planAuthorizationPath(hash({ redirect_uri: DESKTOP_CALLBACK }), app, [DESKTOP_CALLBACK])).toBeNull();
  expect(planAuthorizationPath(hash(), null, [callback])).toBeNull();
  expect(planAuthorizationPath(hash(), app, [])).toBeNull();
});

test("the same tab keeps the handoff only for the original app, community and live callback", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => values.set(key, value) } });
  vi.useFakeTimers();
  const start = Date.now();
  const path = planAuthorizationPath(hash(), app, [callback])!;
  expect(rememberAuthorization(app, "club", path, true)).toBe(true);
  expect(pendingAuthorization(app, "club", [callback])).toBe(path);
  expect(pendingAuthorization(app, "club", [])).toBeNull();
  expect(pendingAuthorization(app, "club", [callback + "/new"])).toBeNull();
  expect(pendingAuthorization(app, "other", [callback])).toBeNull();
  expect(pendingAuthorization("app_" + "f".repeat(20), "club", [callback])).toBeNull();
  vi.setSystemTime(start + 30 * 60_000 + 1);
  expect(pendingAuthorization(app, "club", [callback])).toBeNull();
  values.set(OAUTH_JOIN_RETURN_STORAGE_KEY, "{");
  expect(pendingAuthorization(app, "club", [callback])).toBeNull();
  // The established sign-in-first flow can also belong to a confidential app.
  expect(rememberAuthorization(app, "club", path)).toBe(true);
  expect(pendingAuthorization(app, "club")).toBe(path);
});

test("unavailable tab storage cannot silently start a paid return", () => {
  const path = planAuthorizationPath(hash(), app, [callback])!;
  vi.stubGlobal("window", { sessionStorage: { setItem() {}, getItem() { return null; } } });
  expect(rememberAuthorization(app, "club", path, true)).toBe(false);
  vi.stubGlobal("window", { get sessionStorage() { throw new Error("blocked"); } });
  expect(rememberAuthorization(app, "club", path, true)).toBe(false);
  expect(pendingAuthorization(app, "club", [callback])).toBeNull();
});


test("cancellation returns only state and refusal to an exact, still registered callback", () => {
  const path = planAuthorizationPath(hash(), app, [callback])!;
  expect(canceledPlanReturn(path, app, [callback])).toBe(callback + "?error=access_denied&state=" + fields.state);
  expect(canceledPlanReturn(path, app, [])).toBeNull();
  expect(canceledPlanReturn(path, app, [callback + "/changed"])).toBeNull();
  expect(canceledPlanReturn(path, "another", [callback])).toBeNull();
  expect(canceledPlanReturn(path + "&code=untrusted", app, [callback])).toBeNull();
  expect(canceledPlanReturn("/login", app, [callback])).toBeNull();
});

test("sign-in first can return after cancel even when the SDK forwarded a campaign", () => {
  const path = "/oauth/authorize?" + new URLSearchParams({
    ...fields, utm_source: "youtube", utm_medium: "social", utm_campaign: "launch", utm_content: "clip",
    de_aid: crypto.randomUUID(), de_cid: crypto.randomUUID(),
  });
  expect(canceledPlanReturn(path, app, [callback])).toBe(callback + "?error=access_denied&state=" + fields.state);
  expect(canceledPlanReturn(path, app, [])).toBeNull();
  expect(canceledPlanReturn(path + "&state=second", app, [callback])).toBeNull();
  expect(canceledPlanReturn(path + "&returnTo=/elsewhere", app, [callback])).toBeNull();
  expect(planAuthorizationPath(hash({ utm_source: "youtube" }), app, [callback])).toBeNull();
});
