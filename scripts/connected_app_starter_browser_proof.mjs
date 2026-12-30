// Run the files a founder actually downloads on two simulated HTTPS origins.
// Every request is intercepted. No account, server or payment provider is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdk = join(root, "packages/app-sdk");
const { version } = JSON.parse(await readFile(join(sdk, "package.json"), "utf8"));
const archive = join(root, "apps/web/public/sdk/polynet-app-sdk-" + version + ".tgz");
const dir = await mkdtemp(join(tmpdir(), "polynet-starter-"));
const site = "https://join.studio.example";
const web = "https://www.polynet.ai";
const client_id = "app_" + "a".repeat(20);
const community = { slug: "studio", name: "The Design Studio" };
const user = { id: "pusr_example", name: "Ada", avatar_url: null };
const access = { allowed: true, tier: { key: "member", name: "Studio" }, grants: ["community"] };
const scopes = ["member:read"];
const join_url = web + "/c/studio";
const plans = ["monthly", "annual"].map((billing_period, i) => ({
  key: "member", title: "Studio", price: i ? "$320" : "$32", billing_period,
  checkout_url: join_url + "?plan=member&period=" + billing_period,
}));
const configPath = "/apps/v1/public/config";
let browser;
try {
  execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1", "package/index.html",
    "package/landing.js", "package/landing.css", "package/dist"]);
  const files = new Map();
  for (const file of ["index.html", "landing.js", "landing.css", ...(await readdir(join(dir, "dist"))).filter(f => f.endsWith(".js")).map(f => "dist/" + f)]) {
    const source = await readFile(join(dir, file), "utf8");
    assert.equal(source, await readFile(join(sdk, file), "utf8"), "SDK release is stale at " + file);
    files.set("/" + file, file === "landing.js" ? source.replace('const community = "YOUR-SLUG"', 'const community = "studio"') : source);
  }
  browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const token = "pmem_" + "1".repeat(64);
  let mode = "paid", reads = 0, signIns = 0, grants = 0;
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === site) {
      const file = url.pathname === "/" ? "/index.html" : url.pathname;
      if (files.has(file)) return route.fulfill({ body: files.get(file),
        contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "application/javascript" });
      if (file === "/favicon.ico") return route.fulfill({ status: 204 });
    }
    if (url.origin === web && ["/c/studio", "/oauth/authorize"].includes(url.pathname)) {
      if (url.pathname === "/oauth/authorize") signIns++;
      return route.fulfill({ body: "<title>Hosted confirmation</title>", contentType: "text/html" });
    }
    if (url.origin === web && request.headers().origin === site) {
      const headers = { "Access-Control-Allow-Origin": site, "Access-Control-Allow-Headers": "authorization, content-type",
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS" };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (url.pathname === configPath && url.search === "?community=studio") {
        reads++;
        if (mode === "unconfigured") return route.fulfill({ status: 404, json: {}, headers });
        const selling = mode === "paid";
        return route.fulfill({ headers, json: { community, scopes, client_id, web_origin: web, redirect_urls: [site + "/"],
          admission: { entry: ["open", "approval"].includes(mode) ? mode : "paid", selling, plans: selling ? plans : [], join_url } } });
      }
      if (url.pathname === "/apps/v1/oauth/token" && request.postDataJSON().client_id === client_id) {
        grants++;
        return route.fulfill({ headers, json: { member_token: token, scope: "member:read", user, access, expires_in: 14400 } });
      }
      if (url.pathname === "/apps/v1/member/me" && request.headers().authorization === "Bearer " + token)
        return route.fulfill({ headers, json: { user, access, scopes, community } });
      if (url.pathname === "/apps/v1/oauth/revoke") return route.fulfill({ headers, json: {} });
    }
    errors.push(request.method() + " " + url.pathname);
    return route.abort();
  });
  const load = async next => {
    mode = next;
    await page.goto(site);
    await page.waitForFunction(() => document.querySelector("[role=status]")?.textContent !== "Checking membership options…");
  };
  const button = name => page.getByRole("button", { name, exact: true });
  await load("unconfigured");
  assert(await button("Check again").isVisible());
  await load("approval");
  assert(await button("Request access or sign in").isVisible());
  await load("open");
  assert(await button("Join or sign in").isVisible());
  await load("closed");
  assert.equal(await page.getByRole("button").count(), 1);
  assert(await button("Sign in").isVisible());
  await load("paid");
  await button("View Studio, $32 per month").click();
  await page.waitForURL(join_url + "?plan=member&period=monthly&app=" + client_id + "#**");
  const canceled = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  await page.goto(site + "/?error=access_denied&state=" + canceled.get("state"));
  await button("View plans").click();
  await button("View Studio, $32 per month").waitFor();
  assert.equal(grants, 0);
  assert(await button("View Studio, $32 per month").isVisible());
  assert(await button("View Studio, $320 per year").isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.STARTER_SCREENSHOT) await page.screenshot({ path: process.env.STARTER_SCREENSHOT });
  const initial = reads;
  mode = "closed";
  await button("View Studio, $32 per month").click();
  await button("Check again").waitFor();
  assert.equal(reads, initial + 1);
  assert.equal(page.url(), site + "/");
  await load("paid");
  await button("View Studio, $320 per year").click();
  await page.waitForURL(join_url + "?plan=member&period=annual&app=" + client_id + "#**");
  assert.equal(signIns, 0);
  assert.equal(grants, 0);
  const auth = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  assert.equal(auth.get("scope"), "member:read");
  assert.equal(auth.get("redirect_uri"), site + "/");
  assert(!auth.has("code_verifier"));
  await page.goto(site + "/?code=sample-code&state=" + auth.get("state"));
  await page.getByRole("link", { name: "Open community" }).waitFor();
  assert.equal(page.url(), site + "/");
  assert.equal(grants, 1);
  assert.equal(await page.getByRole("link", { name: "Open community" }).getAttribute("href"), join_url + "/home");
  assert.equal(await page.getByRole("link", { name: "Manage plan" }).getAttribute("href"), join_url + "/settings");
  assert.equal(await page.getByText("View plan").count(), 0);
  await page.reload();
  await button("Sign out").click();
  await button("Sign in").click();
  await page.waitForURL(web + "/oauth/authorize?**");
  assert.equal(signIns, 1);
  assert.deepEqual(errors, []);
  console.log("Packed SDK " + version + " passed on " + browser.browserType().name() +
    " • phone layout, setup, approval, free, closed, changed offer, annual, callback, live access, reload, sign-out and sign-in");
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
