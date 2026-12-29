// Run after npm run build. Exercise the real production imports offline. No
// request leaves the browser, and no account or payment is created.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, devices, webkit } from "playwright";

const dist = join(import.meta.dirname, "../apps/web/dist");
const origin = "https://invitation.invalid";
const id = "chk_" + "1".repeat(32);
const destination = "/c/test?checkout=" + id + "&app=app_" + "2".repeat(20) + "&utm_source=hello%20there#about";
const safari = process.argv.includes("--webkit");
const browser = await (safari ? webkit : chromium).launch();

async function check(path, expected) {
  const context = await browser.newContext(devices[safari ? "iPhone 13" : "Pixel 7"]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const starts = [];
  const documents = [];
  const writes = [];
  let optionalFonts = 0;
  let missingChunks = 0;
  let reopening = false;

  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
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
      if (reopening) return route.fulfill({ contentType: "text/html", body: "Original checkout" });
      return route.fulfill({ contentType: "text/html", path: join(dist, "index.html") });
    }
    if (url.pathname === "/version.json") return route.fulfill({ path: join(dist, "version.json") });
    if (!/^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)) return route.fulfill({ status: 404, body: "" });
    if (/^\/assets\/opsz-.+\.css$/.test(url.pathname)) optionalFonts++;
    if (/^\/assets\/App-.+\.js$/.test(url.pathname)) {
      missingChunks++;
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
      const link = page.getByRole("link", { name: "Continue in a new tab" });
      if (expected === "reopen") {
        await link.waitFor();
        assert.match(await page.locator("body").innerText(), /Don’t pay again/);
        assert.equal(await link.getAttribute("href"), origin + path);
        reopening = true;
        const [next] = await Promise.all([context.waitForEvent("page"), link.click()]);
        await next.getByText("Original checkout").waitFor();
        assert.equal(next.url(), origin + path);
        assert.equal(await next.evaluate(() => window.opener === null && !document.referrer), true);
      } else {
        await page.getByText("Polynet just updated. Refresh to get the latest.").waitFor();
        assert.equal(await link.count(), 0);
      }
      // WebKit can reuse a cached failure on the second document load.
      assert(missingChunks > 0);
      assert.equal(starts.length, 0);
      assert.equal(page.url(), origin + path);
      assert.deepEqual(documents, Array(reopening ? 3 : 2).fill((origin + path).split("#")[0]));
    }
    assert.deepEqual(writes, []);
    console.log(browser.browserType().name(), expected, new URL(origin + path).pathname, "passed");
  } finally {
    await context.close();
  }
}

try {
  await check("/login?with=email&returnTo=" + encodeURIComponent(destination), "login");
  await check("/m/login?returnTo=" + encodeURIComponent("/m" + destination), "login");
  await check(destination, "reopen");
  await check("/m" + destination, "reopen");
  await check("/c/test?checkout=canceled", "refresh");
  await check("/settings/billing?checkout=" + id, "refresh");
} finally {
  await browser.close();
}
