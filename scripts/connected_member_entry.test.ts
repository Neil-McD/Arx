import { expect, test } from "vitest";
import { memberDestination } from "../apps/web/src/components/ConnectedMemberEntry";
import { buildOnboardingUrlForCommunityReturn, buildSetupReturnUrl, readSetupReturnTargetFromSearch } from "../shared/webAppRouteState";

const app = "app_" + "b".repeat(20);
const community = "founders";
const connected = { app_id: app, name: "Example", url: "https://example.org/" };
const member = { signed_in: true, is_owner: false, return_app: connected,
  viewer: { state: "member" as const, setup_required: false, can_request_again: false, reapply_at: null } };

test("only the current community's connected app and live membership can open the native room", () => {
  expect(memberDestination(member, app)).toBe("enter");
  expect(memberDestination({ ...member, viewer: null, is_owner: true }, app)).toBe("enter");
  expect(memberDestination(null, app)).toBe("missing");
  expect(memberDestination({ ...member, return_app: null }, app)).toBe("missing");
  expect(memberDestination(member, "app_" + "d".repeat(20))).toBe("missing");
  expect(memberDestination({ ...member, signed_in: false }, app)).toBe("login");
  expect(memberDestination({ ...member, viewer: { ...member.viewer, setup_required: true } }, app)).toBe("setup");
  expect(memberDestination({ ...member, viewer: { ...member.viewer, state: "blocked" } }, app)).toBe("blocked");
  for (const state of ["visitor", "denied", "pending"] as const) {
    expect(memberDestination({ ...member, viewer: { ...member.viewer, state } }, app)).toBe("unmatched");
  }
});

test("only a server-confirmed returning buyer gets a voluntary rejoin action", () => {
  const viewer = { ...member.viewer, state: "visitor" as const, can_rejoin_on_app: true };
  expect(memberDestination({ ...member, viewer }, app)).toBe("rejoin");
  expect(memberDestination({ ...member, viewer, return_app: null }, app)).toBe("missing");
  expect(memberDestination({ ...member, viewer: { ...viewer, setup_required: true } }, app)).toBe("setup");
  for (const state of ["pending", "denied", "blocked"] as const) {
    expect(memberDestination({ ...member, viewer: { ...viewer, state } }, app)).not.toBe("rejoin");
  }
});

test("member-only survives profile setup without replaying a join, checkout, or external return URL", () => {
  const url = buildOnboardingUrlForCommunityReturn({ community, app, memberOnly: true });
  const target = readSetupReturnTargetFromSearch(new URL(url, "https://example.org").search + "&plan=paid&period=annual&next=//other.example");
  expect(buildSetupReturnUrl(target!)).toBe("/c/founders?intent=member&app=" + app);
  for (const invalid of ["", "https://example.org", app + "&checkout=bad"]) {
    expect(buildSetupReturnUrl({ kind: "community", community, memberOnly: true, app: invalid })).toBeNull();
  }
  expect(buildSetupReturnUrl({ kind: "community", community, plan: "member", app })).toBe("/c/founders?intent=join&plan=member&app=" + app);
});
