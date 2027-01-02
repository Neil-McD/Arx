import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { invalidDesktopChoice, requestsDesktopRenewal } from "../shared/connectedAppMemberScopes";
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

const readOnly = { redirect_uri: "http://127.0.0.1:47615/connected", access_type: "offline", scope: "member:read", prompt: "consent" };
const posting = { ...readOnly, scope: "member:read member:write", desktop_posting: "1" };
const authorizePath = (params: URLSearchParams) => "/oauth/authorize?" + new URLSearchParams([
  ["response_type", "code"], ["client_id", "app_0123456789abcdef0123"], ...params]);
// Refused on the consent page, and never carried through sign-in or setup.
function refuses(params: URLSearchParams, why: string) {
  expect(invalidDesktopChoice(params), why).toBe(true);
  expect(sanitizeOAuthAuthorizeReturnPath(authorizePath(params)), why).toBeNull();
}

test("Mac posting needs a single explicit consent request with precisely the posting scopes", () => {
  expect(invalidDesktopChoice(new URLSearchParams(posting))).toBe(false);
  for (const [name, value] of Object.entries(posting)) {
    const params = new URLSearchParams(posting);
    params.append(name, value);
    refuses(params, name);
    params.delete(name);
    // Without its own flag this is an ordinary request, checked by the server.
    if (name === "desktop_posting") expect(invalidDesktopChoice(params)).toBe(false);
    else refuses(params, name);
  }
  for (const scope of ["member:read", "member:read member:write guide:chat", "member:read member:write member:write"]) {
    refuses(new URLSearchParams({ ...posting, scope }), scope);
  }
  refuses(new URLSearchParams({ ...posting, prompt: "none" }), "prompt");
  // Another client's request is never read as a Mac's.
  expect(invalidDesktopChoice(new URLSearchParams({ redirect_uri: "https://example.com/callback", scope: "member:read guide:chat" }))).toBe(false);
});

test.each(["desktop_read_sync", "desktop_members", "desktop_media"])("%s is asked for exactly, alone or beside any other valid choice", choice => {
  const alone = { ...readOnly, [choice]: "1" };
  const all = { desktop_read_sync: "1", desktop_members: "1", desktop_media: "1" };
  for (const fields of [alone, { ...posting, [choice]: "1" }, { ...readOnly, ...all }, { ...posting, ...all }]) {
    const valid = new URLSearchParams(fields);
    expect(invalidDesktopChoice(valid)).toBe(false);
    // Signing in, and finishing setup, come back to the same request.
    expect(normalizeReturnToPath(authorizePath(valid))).toBe(authorizePath(valid));
    expect(buildSetupReturnUrl({ kind: "oauth", path: authorizePath(valid) })).toBe(authorizePath(valid));
    for (const [name, value] of Object.entries(fields)) {
      const params = new URLSearchParams(fields);
      params.append(name, value);
      refuses(params, name);
      params.delete(name);
      if (!name.startsWith("desktop_")) refuses(params, name);
    }
  }
  for (const change of [{ scope: posting.scope }, { scope: "member:read guide:chat" }, { desktop_posting: "1" }, { prompt: "none" }, { access_type: "online" },
    { [choice]: "true" }, { [choice]: "0" }, { desktop_read_sync: "" }, { desktop_members: "0" }, { desktop_media: "yes" }, { redirect_uri: "https://example.com/connected" }]) {
    refuses(new URLSearchParams({ ...alone, ...change }), JSON.stringify(change));
  }
});

test("consent says when a Mac may see members or files, and only then", () => {
  const note = (posting: boolean, members: boolean, media = false) =>
    renderToStaticMarkup(createElement(DesktopAccessNote, { community: "Run Club", posting, members, media }));
  for (const posting of [false, true]) {
    expect(note(posting, true)).toContain("the member directory of Run Club and the profiles people share there");
    expect(note(posting, false)).not.toContain("member directory");
    expect(note(posting, true).includes("post and reply as you")).toBe(posting);
    expect(note(posting, true)).not.toMatch(/open files|add files/);
    expect(note(posting, false, true)).toContain("open files attached to posts and replies");
    expect(note(posting, false, true).includes("add files and reactions as you, and edit posts and replies you wrote")).toBe(posting);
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
  expect(access({ media: true })).toContain("Read only · Open files ·");
  expect(access({ posting: true, media: true, members: true })).toContain("Read, post and reply · Files, reactions and edits · See members and profiles ·");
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

test("shared Guide permission survives sign-in only for an explicit, short Mac request", () => {
  const guide = { redirect_uri: readOnly.redirect_uri, desktop_guide: "1", scope: "member:read guide:chat", prompt: "consent" };
  const good = authorizePath(new URLSearchParams(guide));
  expect(sanitizeOAuthAuthorizeReturnPath(good)).toBe(good);
  for (const extra of [{ desktop_guide: "0" }, { prompt: "none" }, { access_type: "offline" },
    { scope: "member:read guide:chat member:write" }, { desktop_members: "1" }, { redirect_uri: "https://example.com/" }]) {
    refuses(new URLSearchParams({ ...guide, ...extra }), JSON.stringify(extra));
  }
  const duplicate = new URLSearchParams(guide);
  duplicate.append("desktop_guide", "1");
  refuses(duplicate, "duplicate Guide approval");
});
