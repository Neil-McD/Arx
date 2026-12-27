import { expect, test } from "vitest";
import { requestsDesktopPosting, requestsDesktopRenewal } from "../shared/connectedAppMemberScopes";
import { selectInitialLandingPlanIndex } from "../apps/web/src/components/WebCommunityLandingPage";
import {
  buildOAuthRedirectUrl,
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
