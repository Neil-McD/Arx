import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { requestsDesktopMembers, requestsDesktopPosting, requestsDesktopReadSync, requestsDesktopRenewal } from "../shared/connectedAppMemberScopes";
import { selectInitialLandingPlanIndex } from "../apps/web/src/components/WebCommunityLandingPage";
import { DesktopSignInRows } from "../apps/web/src/components/WebAccountSettingsSection";
import { buildSetupReturnUrl, sanitizeOAuthAuthorizeReturnPath } from "../shared/webAppRouteState";
import { normalizeReturnToPath } from "../workers/polynet-edge/src/cookies";
import {
  buildOAuthRedirectUrl,
  DesktopAccessNote,
  DesktopReadSyncChoice,
  isConnectedAppAuthorizePathname,
} from "../apps/web/src/components/WebConnectedAppAuthorizePage";

test("the desktop consent choice appears only for the exact loopback callback with one offline request", () => {
  const params = new URLSearchParams({ redirect_uri: "http://127.0.0.1:47615/connected" });
  expect(requestsDesktopRenewal(params)).toBe(false);
  params.set("access_type", "offline");
  expect(requestsDesktopRenewal(params)).toBe(true);
  for (const redirect of ["https://other.example/connected", "http://127.0.0.1:47615/", "http://localhost:47615/connected"]) {
    const other = new URLSearchParams(params);
    other.set("redirect_uri", redirect);
    expect(requestsDesktopRenewal(other)).toBe(false);
  }
  const duplicate = new URLSearchParams(params);
  duplicate.append("redirect_uri", "https://other.example/connected");
  expect(requestsDesktopRenewal(duplicate)).toBe(false);
  params.append("access_type", "offline");
  expect(requestsDesktopRenewal(params)).toBe(false);
});

test("Mac posting needs a single explicit consent request with precisely the posting scopes", () => {
  const fields = {
    redirect_uri: "http://127.0.0.1:47615/connected", access_type: "offline",
    scope: "member:read member:write", prompt: "consent", desktop_posting: "1",
  };
  expect(requestsDesktopPosting(new URLSearchParams(fields))).toBe(true);
  for (const [name, value] of Object.entries(fields)) {
    const params = new URLSearchParams(fields);
    params.append(name, value);
    expect(requestsDesktopPosting(params)).toBe(false);
    params.delete(name);
    expect(requestsDesktopPosting(params)).toBe(false);
  }
  for (const scope of ["member:read", "member:read member:write guide:chat", "member:read member:write member:write"]) {
    expect(requestsDesktopPosting(new URLSearchParams({ ...fields, scope }))).toBe(false);
  }
  expect(requestsDesktopPosting(new URLSearchParams({ ...fields, prompt: "none" }))).toBe(false);
});

test("read sync is asked for exactly, with read-only or with a valid posting request", () => {
  const readOnly = {
    redirect_uri: "http://127.0.0.1:47615/connected", access_type: "offline",
    scope: "member:read", prompt: "consent", desktop_read_sync: "1",
  };
  const posting = { ...readOnly, scope: "member:read member:write", desktop_posting: "1" };
  const path = (params: URLSearchParams) => "/oauth/authorize?" + new URLSearchParams([
    ["response_type", "code"], ["client_id", "app_0123456789abcdef0123"], ...params]);
  for (const fields of [readOnly, posting]) {
    const valid = new URLSearchParams(fields);
    expect(requestsDesktopReadSync(valid)).toBe(true);
    // Signing in, and finishing setup, come back to the same request.
    expect(normalizeReturnToPath(path(valid))).toBe(path(valid));
    expect(buildSetupReturnUrl({ kind: "oauth", path: path(valid) })).toBe(path(valid));
    for (const [name, value] of Object.entries(fields)) {
      const params = new URLSearchParams(fields);
      params.append(name, value);
      expect(requestsDesktopReadSync(params), name).toBe(false);
      expect(sanitizeOAuthAuthorizeReturnPath(path(params)), name).toBeNull();
      params.delete(name);
      expect(requestsDesktopReadSync(params), name).toBe(false);
      if (!["desktop_read_sync", "redirect_uri"].includes(name)) expect(sanitizeOAuthAuthorizeReturnPath(path(params)), name).toBeNull();
    }
  }
  for (const change of [{ scope: posting.scope }, { scope: "member:read guide:chat" }, { desktop_posting: "1" }, { prompt: "none" },
    { desktop_read_sync: "true" }, { redirect_uri: "https://example.com/connected" }]) {
    expect(requestsDesktopReadSync(new URLSearchParams({ ...readOnly, ...change }))).toBe(false);
  }
});

test("the member directory is asked for exactly, alone or beside a valid posting or read sync request", () => {
  const alone = {
    redirect_uri: "http://127.0.0.1:47615/connected", access_type: "offline",
    scope: "member:read", prompt: "consent", desktop_members: "1",
  };
  const sync = { ...alone, desktop_read_sync: "1" };
  const posting = { ...alone, scope: "member:read member:write", desktop_posting: "1" };
  const path = (params: URLSearchParams) => "/oauth/authorize?" + new URLSearchParams([
    ["response_type", "code"], ["client_id", "app_0123456789abcdef0123"], ...params]);
  for (const fields of [alone, sync, posting, { ...posting, desktop_read_sync: "1" }]) {
    const valid = new URLSearchParams(fields);
    expect(requestsDesktopMembers(valid)).toBe(true);
    expect(normalizeReturnToPath(path(valid))).toBe(path(valid));
    expect(buildSetupReturnUrl({ kind: "oauth", path: path(valid) })).toBe(path(valid));
    for (const [name, value] of Object.entries(fields)) {
      const params = new URLSearchParams(fields);
      params.append(name, value);
      expect(requestsDesktopMembers(params), name).toBe(false);
      expect(sanitizeOAuthAuthorizeReturnPath(path(params)), name).toBeNull();
    }
  }
  for (const change of [{ scope: posting.scope }, { scope: "member:read guide:chat" }, { desktop_posting: "1" }, { desktop_read_sync: "0" },
    { prompt: "none" }, { access_type: "online" }, { desktop_members: "true" }, { redirect_uri: "https://example.com/connected" }]) {
    const params = new URLSearchParams({ ...alone, ...change });
    expect(requestsDesktopMembers(params), JSON.stringify(change)).toBe(false);
    expect(sanitizeOAuthAuthorizeReturnPath(path(params))).toBeNull();
  }
});

test("consent says when a Mac may see members, and only then", () => {
  const note = (posting: boolean, members: boolean) => renderToStaticMarkup(createElement(DesktopAccessNote, { community: "Run Club", posting, members }));
  for (const posting of [false, true]) {
    expect(note(posting, true)).toContain("the member directory of Run Club and the profiles people share there");
    expect(note(posting, false)).not.toContain("member directory");
    expect(note(posting, true).includes("post and reply as you")).toBe(posting);
  }
});

test("read sync is a labelled choice of its own, and Settings names what each Mac may do", () => {
  const choice = (checked: boolean, disabled = false) => renderToStaticMarkup(createElement(DesktopReadSyncChoice,
    { community: "Run Club", checked, disabled, onChange() {} }));
  for (const text of ["Sync what you’ve read on this Mac", "Run Club", "marks it read for you in Polynet", "doesn’t add posting, replies or reactions"]) {
    expect(choice(true)).toContain(text);
  }
  expect(choice(true)).toContain("checked");
  expect(choice(false)).not.toContain("checked");
  expect(choice(true, true)).toContain("disabled");
  const access = (fields: object) => renderToStaticMarkup(createElement(DesktopSignInRows, {
    rows: [{ id: "s", app: "PolyNet for Mac", community: "Run Club", createdAt: 1, expiresAt: 2, ...fields }],
    inboxes: [], busy: null, error: false, onEndApp() {}, onEndInbox() {}, onRetry() {},
  }));
  expect(access({})).toContain("Read only ·");
  expect(access({ members: true })).toContain("Read only · See members and profiles ·");
  expect(access({ readSync: true })).toContain("Read and sync what you’ve read ·");
  expect(access({ posting: true })).toContain("Read, post and reply ·");
  expect(access({ posting: true, readSync: true })).toContain("Read, post, reply and sync what you’ve read ·");
});

test("selectInitialLandingPlanIndex pre-selects requested tier or billing period cleanly", () => {
  const plans = [
    { plan: null, billing_period: "monthly" },
    { plan: null, billing_period: "annual" },
    { plan: "setter", billing_period: "monthly" },
    { plan: "cris", billing_period: "monthly" },
  ];
  expect(selectInitialLandingPlanIndex(plans, null)).toBe(0);
  expect(selectInitialLandingPlanIndex(plans, "member")).toBe(0);
  expect(selectInitialLandingPlanIndex(plans, "member", "annual")).toBe(1);
  expect(selectInitialLandingPlanIndex(plans, null, "annual")).toBe(1);
  expect(selectInitialLandingPlanIndex(plans, "setter")).toBe(2);
  expect(selectInitialLandingPlanIndex(plans, "CRIS")).toBe(3);
  expect(selectInitialLandingPlanIndex(plans, "unknown")).toBe(0);
});

test("OAuth authorize pathname matcher and redirect URL builder preserve query state cleanly", () => {
  expect(isConnectedAppAuthorizePathname("/oauth/authorize")).toBe(true);
  expect(isConnectedAppAuthorizePathname("/oauth/authorize/")).toBe(true);
  expect(isConnectedAppAuthorizePathname("/m/oauth/authorize")).toBe(true);
  expect(isConnectedAppAuthorizePathname("/oauth/other")).toBe(false);
  expect(isConnectedAppAuthorizePathname("/login")).toBe(false);

  expect(
    buildOAuthRedirectUrl("https://app.example.com/api/auth/callback?existing=1", {
      code: "pcode_123",
      state: "xyz",
    }),
  ).toBe("https://app.example.com/api/auth/callback?existing=1&code=pcode_123&state=xyz");
  expect(
    buildOAuthRedirectUrl("http://localhost:3000/callback", {
      error: "access_denied",
      state: "abc",
    }),
  ).toBe("http://localhost:3000/callback?error=access_denied&state=abc");
});
