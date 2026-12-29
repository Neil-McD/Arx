// Run after npm run build. Exercise the real production imports offline. No
// request leaves the browser, and no account or payment is created.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, devices, webkit } from "playwright";

const dist = join(import.meta.dirname, "../apps/web/dist");
const origin = "https://invitation.invalid";
const id = "chk_" + "1".repeat(32);
const attribution = "app=app_" + "2".repeat(20) + "&utm_source=hello%20there#about";
const invitation = "/c/test?" + attribution;
const destination = "/c/test?checkout=" + id + "&" + attribution;
const safari = process.argv.includes("--webkit");
const browser = await (safari ? webkit : chromium).launch();

async function check(path, expected, missing = "App", blockStorage = false) {
  const context = await browser.newContext(devices[safari ? "iPhone 13" : "Pixel 7"]);
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.addCookies([{ name: "fixture", value: "private", url: origin }]);
  await context.addInitScript(block => {
    window.__ARX_RUNTIME__ = { VITE_CONVEX_URL: "https://fixture.convex.cloud" };
    if (block) Object.defineProperty(window, "sessionStorage", { get() { throw new Error("Unavailable"); } });
  }, blockStorage);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const starts = [];
  const documents = [];
  const writes = [];
  let optionalFonts = 0;
  let missingChunks = 0;
  let available = false;
  const refreshes = [];
  const offers = [];
  const crashes = [];
  page.on("pageerror", error => crashes.push(error.message));
  page.on("console", line => {
    const message = line.text();
    if (!message.includes("Web UI crashed")) return;
    // A sustained outage should reach the error boundary with the actual
    // failed import. An undefined module or unrelated render error must fail.
    if (expected === "manual" && /Importing a module script failed|Failed to fetch dynamically imported module/i.test(message)) return;
    crashes.push(message);
  });

  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    // Run the real app, including its checkout return. Stub the anonymous
    // session, offer, visit counter and health check. No live requests.
    if (url.hostname.endsWith(".convex.cloud")) {
      const headers = {
        "access-control-allow-origin": origin, "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "*",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const { path, args } = request.postDataJSON();
      let value = null;
      if (path === "communityLanding:getCommunityLandingPage") {
        offers.push(args[0]);
        value = {
          ok: true, community: { name: "Test group", slug: "test", courses: [], member_count: 3 },
          gate: "checkout", available: true, events: [], signed_in: false,
          plans: [{ billing_period: "monthly", name: "Member", price: "$5", label: "Member", title: "Member", plan: null, includes: [] }],
        };
      } else if (path !== "probe:health" && path !== "communityLanding:recordCommunityLandingVisit") {
        writes.push(path);
      }
      return route.fulfill({ headers, json: { status: "success", value, logLines: [] } });
    }
    if (request.method() !== "GET") writes.push(url.pathname);
    if (url.origin !== origin) return route.abort();
    if (request.resourceType() === "document") {
      if (url.pathname === "/api/auth/google/start") {
        starts.push(url);
        // A slow redirect gives an erroneous preload-triggered reload time to run.
        await delay(450);
        return route.fulfill({ contentType: "text/html", body: "Sign-in gateway" });
      }
      documents.push(request.url());
      return route.fulfill({ contentType: "text/html", path: join(dist, "index.html") });
    }
    if (url.pathname === "/api/auth/session") return route.fulfill({ json: { ok: true, session: null } });
    if (url.pathname === "/version.json") return route.fulfill({ path: join(dist, "version.json") });
    if (!/^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)) return route.fulfill({ status: 404, body: "" });
    if (/^\/assets\/opsz-.+\.css$/.test(url.pathname)) optionalFonts++;
    if (request.resourceType() === "fetch") {
      const headers = await request.allHeaders();
      refreshes.push({ path: url.pathname, cookie: headers.cookie, referrer: headers.referer });
    }
    if (url.pathname.startsWith("/assets/" + missing + "-") && url.pathname.endsWith(".js") && !available) {
      missingChunks++;
      if (expected === "auto") available = true;
      return route.fulfill({ status: 404, body: "" });
    }
    return route.fulfill({ path: join(dist, url.pathname) });
  });
  try {
    await page.goto(origin + path, { waitUntil: "commit" });
    if (expected === "login") {
      await page.getByText("Sign-in gateway").waitFor();
      assert.equal(optionalFonts, 0);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].searchParams.get("return_to"), new URL(origin + path).searchParams.get("returnTo"));
      assert.equal(documents.length, 1);
    } else {
      const offer = path === invitation;
      const retry = page.getByRole("button", { name: offer ? "Refresh" : "Check again", exact: true });
      if (expected === "refresh") {
        await page.getByText("Polynet just updated. Refresh to get the latest.").waitFor();
        assert.equal(await retry.count(), 0);
        // A canceled checkout gets normal community recovery. The unrelated
        // Billing page keeps its own refresh behavior.
        assert.equal(refreshes.length, path.startsWith("/c/") ? 1 : 0);
      } else {
        if (expected === "manual") {
          await retry.waitFor();
          assert.equal((await page.locator("body").innerText()).includes("Don’t pay again"), !offer);
          assert.equal(documents.length, 2);
          assert.equal(offers.length, 0);
          available = true;
          await retry.click();
        }
        const card = page.locator(".offer-membership .cl-card").first();
        if (offer) {
          const join = card.getByRole("button", { name: "Join for $5/month", exact: true });
          await join.waitFor();
          assert(await join.isEnabled());
        } else {
          await card.getByText("Almost there", { exact: true }).waitFor();
          assert.match(await card.innerText(), /Sign in with the email you paid with/);
          assert.equal(await card.getByText("Continue with email").count(), 1);
          assert.equal(await card.getByRole("button", { name: /Join for/ }).count(), 0);
        }
        assert.equal(context.pages().length, 1);
        assert.deepEqual(offers, [{ communitySlug: "test", appId: "app_" + "2".repeat(20) }]);
        assert.deepEqual(crashes, []);
        assert.equal(refreshes.length, expected === "manual" ? 2 : 1);
        assert(refreshes.every(item => item.path.startsWith("/assets/" + missing + "-") && !item.cookie && !item.referrer));
      }
      // WebKit can reuse a cached failure on the second document load.
      assert(missingChunks > 0);
      assert.equal(starts.length, 0);
      // The healthy app selects the mobile shell via history.replaceState.
      // Every network navigation retains the exact original path and search.
      const finalPath = expected === "refresh" || offer ? path : "/m" + destination;
      await page.waitForURL(origin + finalPath);
      assert.equal(page.url(), origin + finalPath);
      assert.deepEqual(documents, Array(expected === "manual" ? 3 : 2).fill((origin + path).split("#")[0]));
    }
    assert.deepEqual(writes, []);
    console.log(browser.browserType().name(), expected, new URL(origin + path).pathname,
      expected === "login" ? "AuthKit" : missing + (blockStorage ? " (storage blocked)" : ""), "passed");
  } finally {
    await context.close();
  }
}

try {
  await check("/login?with=email&returnTo=" + encodeURIComponent(destination), "login");
  await check("/m/login?returnTo=" + encodeURIComponent("/m" + destination), "login");
  await check(invitation, "auto", "WebPublicVisitorShell");
  await check(invitation, "manual", "WebPublicVisitorShell");
  await check(invitation, "auto", "WebCommunityLandingPage");
  await check(destination, "auto");
  await check("/m" + destination, "auto", "WebAccountMenu");
  await check(destination, "auto", "index");
  await check(destination, "manual");
  await check("/m" + destination, "manual", "index");
  await check(destination, "manual", "App", true);
  await check("/c/test?checkout=canceled", "refresh");
  await check("/settings/billing?checkout=" + id, "refresh");
} finally {
  await browser.close();
}
