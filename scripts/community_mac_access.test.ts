import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { CommunityMacAccess } from "../apps/web/src/components/CommunityMacAccess";
import type { DesktopAccess } from "../shared/cloudConnectedAppsGateway";

function render(desktop: DesktopAccess, busy = false, copied = false) {
  return renderToStaticMarkup(createElement(CommunityMacAccess, {
    desktop, busy, copied, onEnable() {}, onCopy() {},
  }));
}

test("Mac setup explains both approvals before enabling and only shares a confirmed link", () => {
  const off = render({ status: "available" });
  expect(off).toContain("Enable Mac access");
  expect(off).toContain("read-only offline copy");
  expect(off).toContain("Text posts and replies need separate approval");
  expect(off).not.toContain("Copy community link");
  expect(render({ status: "available" }, true)).toContain("disabled");
  const enabled = { status: "enabled", communityUrl: "https://www.polynet.ai/c/example", appId: "app_abc" } as const;
  const on = render(enabled);
  expect(on).toContain("Enabled.");
  expect(on).toContain("Connect in the Mac app");
  expect(on).toContain(enabled.communityUrl);
  expect(on).toContain("Copy community link");
  expect(on).not.toContain(enabled.appId);
  expect(on).not.toContain("Enable Mac access");
  expect(render(enabled, false, true)).toContain("Copied");
});

test("full and conflicting registrations point to recovery without offering a write", () => {
  const full = render({ status: "full" });
  const conflict = render({ status: "conflict", name: "Local project" });
  expect(full).toContain("All three app slots");
  expect(conflict).toContain("Local project");
  for (const state of [full, conflict]) {
    expect(state).toContain("Manage");
    expect(state).not.toContain("<button");
  }
});
