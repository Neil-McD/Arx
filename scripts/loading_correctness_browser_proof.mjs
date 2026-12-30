import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { proveCommunityEntryRecovery } from "./fixtures/communityEntryRecovery.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(
  new URL("../apps/web/package.json", import.meta.url),
);
const { createServer } = await import(require.resolve("vite"));
const gateway = (names) =>
  names
    .map(
      (name) =>
        `export const ${name} = args => window.fixtureRequest(${JSON.stringify(name)}, args);`,
    )
    .join("\n");
const mocks = {
  // Keep the real live-query hook. Tests can publish an access change on
  // a local watch without opening a network connection.
  "shared/convexRealtimeAuth.ts": `
    export * from "./convexRealtimeAuth.ts?real";
    import { acquireAuthenticatedConvexRealtimeClient as acquire } from "./convexRealtimeAuth.ts?real";
    export function acquireAuthenticatedConvexRealtimeClient(params) {
      if (!window.fixtureWatch) return acquire(params);
      return { client: { watchQuery: window.fixtureWatch }, close() {} };
    }`,
  "shared/cloudCommunityLandingGateway.ts": 'export const startCommunityLandingCheckout = (session, input) => window.fixtureRequest("startCommunityLandingCheckout", input);\n' + gateway([
    "fetchCommunityLanding", "joinCommunityFromLanding",
    "finishCommunityLandingCheckout", "recordCommunityLandingVisit", "cancelCommunityJoinRequestFromLanding",
  ]),
  "shared/cloudFounderBillingGateway.ts": `export const EMPTY_FOUNDER_BILLING_OVERVIEW = { communities: [] };\n${gateway(["loadCloudFounderBillingOverview", "startCloudFounderBillingPortal", "startCloudFounderSubscriptionCheckout", "switchCloudFounderSubscriptionTier"])}`,
  "shared/cloudCommunityAdminGateway.ts": gateway([
    "getCloudCommunityHomeSnapshot",
    "createCloudCommunity",
    "leaveCloudCommunity",
    "fetchCloudCommunitySettings",
    "fetchCloudCommunityMemberSettingsRow",
    "saveCloudCommunityMemberSettings",
    "saveCloudCommunitySettings",
    "archiveCloudCommunity",
    "restoreCloudCommunityWithoutPayment",
    "banCloudCommunityMember",
    "fetchCloudCommunityAnalyticsSnapshot",
    "fetchCloudCommunityMemberBillingHistory",
    "fetchCloudCommunityRetentionAnalytics",
    "removeCloudCommunityMember",
    "setCloudCommunityMemberRole",
    "deleteCloudCommunityResource",
    "deleteCloudCommunityResourceModule",
    "ingestCloudCommunitySources",
    "listCloudCommunityResourceModuleRows",
    "listCloudCommunityResourceRows",
    "moveCloudCommunityResourceToModule",
    "prepareCloudCommunityBrandingField",
    "reorderCloudCommunityResourceModules",
    "reorderCloudCommunityResources",
    "saveCloudCommunityResource",
    "saveCloudCommunityResourceModule",
    "uploadCloudCommunityResourceSourceFile",
  ]),
  "shared/cloudCommunityPlanChangeGateway.ts": gateway(["openCloudMemberBilling", "changeCloudMyCommunityPlan", "stopCloudRefundedRenewal"]),
  "shared/cloudCommunityTiersGateway.ts": `export * from "./cloudCommunityTiersGateway.ts?real";
    ${gateway(["fetchCloudCommunityPlanSettings", "connectBillingSource"])}`,
  "shared/cloudCommunityPodsGateway.ts": `export * from "./cloudCommunityPodsGateway.ts?real";
    ${gateway(["fetchCloudCommunityPods"])}`,
  "shared/cloudCommunityEventsGateway.ts": gateway([
    "listCloudCommunityEvents",
    "saveCloudCommunityEvent",
    "cancelCloudCommunityEvent",
    "restoreCloudCommunityEvent",
  ]),
  "shared/cloudCommunityAccessGateway.ts": `export * from "./cloudCommunityAccessGateway.ts?real";
    ${gateway(["fetchCloudMyCommunityAccessBySlug", "fetchCloudMyCommunityAccessById"])}`,
  "shared/cloudPublicFunnelGateway.ts": `export * from "./cloudPublicFunnelGateway.ts?real";
    ${gateway(["refreshCloudCommunityPresence"])}`,
  "shared/cloudCommunityHomeMomentsGateway.ts": gateway(["fetchMemberHomeSteps"]),
  "shared/cloudCommunityMemberRecordsGateway.ts": `export * from "./cloudCommunityMemberRecordsGateway.ts?real";
    ${gateway(["listCloudCommunityMemberDirectory", "getCloudCommunityMemberProfile"])}`,
  "shared/cloudCommunityOnboardingGateway.ts": `export * from "./cloudCommunityOnboardingGateway.ts?real";
    ${gateway(["fetchMemberOnboardingArrival", "dismissMemberOnboardingArrival"])}`,
  "shared/cloudCommunityClassroomGateway.ts": `export * from "./cloudCommunityClassroomGateway.ts?real";
    ${gateway(["fetchMyLessonProgress"])}`,
  "shared/cloudCommunityNotesGateway.ts": `export * from "./cloudCommunityNotesGateway.ts?real";
    ${gateway(["fetchCommunityNotes"])}`,
  "shared/cloudCommunityMembershipGateway.ts": gateway([
    "listCloudCommunityMembershipRows",
    "countCloudCommunityMembershipRows",
  ]),
  "shared/cloudProfilesGateway.ts": gateway([
    "listCloudProfileRowsByUserIds",
    "checkCloudProfileHandleAvailability",
    "loadCloudAccountSetupStatus",
    "resolveCloudOnboardingProfileDetail",
    "recordMemberTimezoneRpc",
    "fetchCloudProfileDetailByUserId",
    "prepareCloudProfileAvatarField",
    "upsertCloudProfileDetail",
  ]),
};
const baselineArg = process.argv.find(
  (arg) => arg === "--baseline" || arg.startsWith("--baseline="),
);
const baseline = Boolean(baselineArg);
const baselineRef = baselineArg?.split("=").slice(1).join("=") || "HEAD";
const baselineFiles = new Map();
if (baseline)
  for (const path of execFileSync("git", ["diff", "--name-only", baselineRef], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split("\n")) {
    if (
      /\.(ts|tsx)$/.test(path) &&
      !path.startsWith("scripts/") &&
      execFileSync("git", ["ls-tree", baselineRef, "--", path], {
        cwd: root,
        encoding: "utf8",
      }).trim()
    ) {
      baselineFiles.set(
        join(root, path),
        execFileSync("git", ["show", `${baselineRef}:${path}`], {
          cwd: root,
          encoding: "utf8",
        }),
      );
    }
  }
const server = await createServer({
  configFile: join(root, "apps/web/vite.config.ts"),
  root: join(root, "apps/web"),
  server: { port: 0, host: "127.0.0.1" },
  plugins: [
    {
      name: "loading-proof",
      enforce: "pre",
      load(id) {
        for (const [path, code] of Object.entries(mocks))
          if (id === join(root, path)) return code;
        if (baselineFiles.has(id)) return baselineFiles.get(id);
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__loading-proof")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              req.url,
              `<!doctype html><html data-design="v1"><body><div id="root"></div><script type="module" src="/@fs/${root}scripts/fixtures/loadingCorrectness.tsx"></script></body></html>`,
            ),
          );
        });
      },
    },
  ],
});
await server.listen();
if (process.argv.includes("--preview-events")) {
  console.log(`Local Events preview: ${server.resolvedUrls.local[0]}__loading-proof?events-preview`);
  await new Promise(() => {});
}
let browser;
try {
  const useWebKit = process.argv.includes("--webkit");
  browser = await (useWebKit ? webkit : chromium).launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  const errors = [];
  await page.exposeFunction("setMemberViewport", (phone) => page.setViewportSize(
    phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
  ));
  let pendingImage;
  let imageReady = false;
  const imageBody =
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#39756c"/><circle cx="40" cy="30" r="12" fill="#e8e8e8"/><path d="M15 75a25 25 0 0 1 50 0" fill="#e8e8e8"/></svg>';
  const requests = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("request", (request) => requests.push(request.url()));
  await page.route("**/*", (route) => {
    if (route.request().url() === "https://fixture.invalid/avatar.svg") {
      if (imageReady)
        return route.fulfill({ contentType: "image/svg+xml", body: imageBody });
      pendingImage = route;
      return;
    }
    return new URL(route.request().url()).hostname === "127.0.0.1"
      ? route.continue()
      : route.abort();
  });
  await page.goto(server.resolvedUrls.local[0] + "__loading-proof");
  await page.waitForFunction(
    () => typeof window.runLoadingProof === "function",
  );
  const output = join(root, "artifacts/loading-correctness");
  await mkdir(output, { recursive: true });
  await page.exposeFunction("captureLoadingProofState", async (name) => {
    assert(["events-session-error", "profile-session-error", "events-ongoing", "events-history", "events-agenda", "events-agenda-history", "member-billing", "member-billing-phone", "member-returns", "member-returns-phone", "address-draft", "payout-country", "address-phone", "payout-phone"].includes(name));
    await page.screenshot({ path: join(output, `${name}.png`) });
  });
  const results = await page.evaluate(
    (baseline) => window.runLoadingProof(baseline),
    baseline,
  );
  if (!baseline) results.push(...await proveCommunityEntryRecovery(browser, join(root, "apps/web/index.html")));
  console.log(JSON.stringify({ results, errors }, null, 2));
  await writeFile(
    join(output, baseline ? "baseline.json" : useWebKit ? "webkit-results.json" : "results.json"),
    JSON.stringify({ results, errors }, null, 2),
  );
  if (!baseline) {
    await page.evaluate(() =>
      window.showLoadingVisual("loading", "https://fixture.invalid/avatar.svg"),
    );
    await page.getByRole("status").getByText("Loading…").waitFor();
    const avatar = page.locator(".proof-avatar");
    const before = await avatar.boundingBox();
    const nameBefore = await page
      .getByRole("textbox", { name: "Name", exact: true })
      .boundingBox();
    assert.equal(await avatar.textContent(), "");
    assert.notEqual(
      await avatar.evaluate((el) => getComputedStyle(el).backgroundColor),
      "rgb(255, 255, 0)",
    );
    await page.screenshot({ path: join(output, "profile-loading.png") });
    assert(pendingImage, "image request was not started");
    imageReady = true;
    await pendingImage.fulfill({
      contentType: "image/svg+xml",
      body: imageBody,
    });
    await avatar.locator("img").waitFor();
    const after = await avatar.boundingBox();
    assert.equal(before.width, after.width);
    assert.equal(before.height, after.height);
    await page.evaluate(() =>
      window.showLoadingVisual("ready", "https://fixture.invalid/avatar.svg"),
    );
    await page
      .getByRole("status")
      .getByText("Saved", { exact: true })
      .waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img")].every(
        (image) => image.complete && image.naturalWidth > 0,
      ),
    );
    assert.equal(
      nameBefore.y,
      (
        await page
          .getByRole("textbox", { name: "Name", exact: true })
          .boundingBox()
      ).y,
      "profile fields shifted after photo hydration",
    );
    await page.screenshot({ path: join(output, "profile-ready.png") });
    await page.getByLabel("Bio", { exact: true }).fill("");
    await page
      .getByRole("status")
      .getByText("Unsaved", { exact: true })
      .waitFor();
    await page.screenshot({ path: join(output, "profile-dirty.png") });
    await page.evaluate(() => window.showLoadingVisual("error", null));
    await page.getByRole("alert").waitFor();
    await page.screenshot({ path: join(output, "profile-error.png") });
    await writeFile(
      join(output, "visual.json"),
      JSON.stringify(
        {
          avatarBefore: before,
          avatarAfter: after,
          imageRequests: requests.filter(
            (url) => url === "https://fixture.invalid/avatar.svg",
          ).length,
          errors,
        },
        null,
        2,
      ),
    );
  }
  if (errors.length || results.some((result) => result.error))
    process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
