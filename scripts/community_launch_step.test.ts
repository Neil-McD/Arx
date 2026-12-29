import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test } from "vitest";

import { monthlyCentsFromText } from "../apps/web/src/v1/startCommunityExtras";

// Starting a community ends on a launch step (the invite link, and the way
// in), shown for a community that was created and not opened yet. It replaced
// the knowledge step (Nov 16); the same rules hold: one blocking surface from
// the global overlay host, and one inference-free completion.
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const step = read("apps/web/src/components/WebCommunityLaunchStep.tsx");
const controller = read("apps/web/src/controllers/useWebStartedCommunityController.ts");
const appSource = read("apps/web/src/App.tsx");
const overlayHostSource = read("apps/web/src/components/WebGlobalOverlayHost.tsx");

test("the launch step is a required, non-dismissible step in the shared blocking modal", () => {
  expect(step).toContain("<WebBlockingSetupModal");
  expect(step).not.toMatch(/dismissible=/);
  expect(step).not.toContain("<main");
  expect(step).toContain("<KitStartLaunch");
});

test("the knowledge step and its intake stay deleted", () => {
  for (const gone of ["apps/web/src/components/WebBuilderKnowledgeSetup.tsx", "apps/web/src/components/WebCommunityKnowledgeSourceIntake.tsx"]) {
    expect(existsSync(resolve(process.cwd(), gone))).toBe(false);
  }
  expect(read("apps/web/src/styles/community-and-content.css")).not.toMatch(/builder-knowledge-setup|knowledge-source-intake/);
});

test("opening the community is the one completion, with no resource build", () => {
  expect(controller).toContain("completeCloudBuilderKnowledgeSetup({");
  expect(controller).not.toContain("buildCloudBuilderKnowledgeResources");
  expect(controller).toMatch(/if \(!result\.ok\) throw new Error\(/);
  // The community opens where the step says: Home in design v1.
  expect(controller).toMatch(/params\.enterCommunity\(\{[\s\S]*?communityTab: params\.tab,/);
  expect(appSource).toContain('const launchTab = "agent" as const;');
});

test("launch verifies the persisted offer against the visitor page without writing a fallback", () => {
  expect(step).toContain("fetchCloudCommunitySettings({ session, communityId })");
  expect(step).toContain("fetchCommunityLanding(null, slug)");
  expect(step).not.toContain("saveCloudCommunitySettings");
  expect(step).not.toContain("sessionStorage");
  expect(step).toContain("if (shareReady && !saving)");
});

test("the launch step is projected through the canonical global overlay host", () => {
  const hostPropsSource = read("apps/web/src/controllers/buildWebAppHostProps.ts");
  const projectionIndex = appSource.indexOf("const globalOverlayHostProps = buildWebAppGlobalOverlayProps(");
  const routeHoldIndex = appSource.indexOf("if (shouldHoldRouteForAccess)");
  const workspaceIndex = appSource.lastIndexOf("<WebAppCompositionRoot");
  expect(projectionIndex).toBeGreaterThan(0);
  expect(projectionIndex).toBeLessThan(routeHoldIndex);
  expect(workspaceIndex).toBeGreaterThan(routeHoldIndex);
  expect(hostPropsSource).toContain("communityLaunchProps:");
  expect(overlayHostSource).toContain("props.communityLaunchProps");
  expect(overlayHostSource).toContain("<WebCommunityLaunchStep");
  expect(appSource).not.toContain("<WebCommunityLaunchStep");
});

test("a price is dollars a month; anything else is not a price", () => {
  expect(monthlyCentsFromText("29")).toBe(2900);
  expect(monthlyCentsFromText("$29.50")).toBe(2950);
  expect(monthlyCentsFromText(" 9.9 ")).toBe(990);
  for (const bad of ["", "0", "free", "29.999", "-5", "1e3"]) expect(monthlyCentsFromText(bad)).toBeNull();
});
