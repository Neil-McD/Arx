// Run after npm run build. Only serve the built app and synthetic responses.
// In particular, never send an approval to a Mac listening on the real port.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, webkit } from "playwright";

const dist = join(import.meta.dirname, "../apps/web/dist");
const host = "https://polynet.invalid";
const callback = "http://127.0.0.1:47615/connected";
const input = {
  response_type: "code", client_id: "polynet-mac-inbox", redirect_uri: callback,
  code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "s".repeat(32),
  scope: "inbox", access_type: "offline", prompt: "consent",
};
const entry = "/oauth/authorize?" + new URLSearchParams(input);
const user = { id: "fixture", email: "sam@example.com" };
const session = { user, access_token: "fixture", expires_at: Math.floor(Date.now()/1000) + 3600 };
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const browser = await engine.launch();

async function check(choice) {
  const narrow = choice === "short";
  const context = await browser.newContext({ viewport: narrow ? { width: 360, height: 680 } : { width: 1200, height: 780 }, serviceWorkers: "block" });
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.addInitScript(() => {
    window.__ARX_RUNTIME__ = { VITE_CONVEX_URL: "https://fixture.convex.cloud" };
  });
  const approvals = [], crashes = [], unexpected = [], redirects = [];
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => crashes.push(error.message));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === "https://fixture.convex.cloud") {
      const headers = {
        "access-control-allow-origin": host, "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type, Convex-Client",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const { path, args } = request.postDataJSON();
      let value = null;
      if (path === "auth:bootstrapActor") value = { authSubject: args[0].authSubject };
      else if (path === "macInbox:getMacInboxConsent") value = {
        name: "Sam Synthetic", email: user.email, email_verified: choice !== "verify", setup_required: choice === "setup",
      };
      else if (path === "macInbox:approveMacInbox") {
        approvals.push(args[0]);
        value = { code: "synthetic-code" };
      } else if (path !== "probe:health") unexpected.push(path);
      return route.fulfill({ headers, json: { status: "success", value, logLines: [] } });
    }
    if (url.origin + url.pathname === callback) {
      redirects.push(Object.fromEntries(url.searchParams));
      return route.fulfill({ contentType: "text/html", body: "Back on the Mac" });
    }
    if (url.origin !== host) return route.abort();
    if (request.method() !== "GET") unexpected.push(request.method() + " " + url.pathname);
    if (request.resourceType() === "document") {
      if (["/onboarding", "/login"].includes(url.pathname)) return route.fulfill({ contentType: "text/html", body: "Continue" });
      return route.fulfill({ contentType: "text/html", path: join(dist, "index.html") });
    }
    if (url.pathname === "/api/auth/session") return route.fulfill({ json: { ok: true, session: choice === "login" ? null : session } });
    if (url.pathname === "/version.json" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)) return route.fulfill({ path: join(dist, url.pathname) });
    return route.fulfill({ status: 404, body: "" });
  });
  try {
    await page.goto(host + entry + (choice === "invalid" ? "&scope=member" : ""), { waitUntil: "commit" });
    const allow = page.getByRole("button", { name: /Allow for/ });
    if (choice === "login") {
      await page.waitForURL(url => url.pathname === "/login");
      assert.equal(new URL(page.url()).searchParams.get("returnTo"), entry);
    } else if (choice === "invalid") {
      await page.getByText("This link isn’t valid").waitFor();
      assert.equal(await allow.count(), 0);
    } else {
      await page.getByText(user.email, { exact: true }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.MAC_INBOX_SHOTS && ["long", "short"].includes(choice))
        await page.screenshot({ path: join(process.env.MAC_INBOX_SHOTS, engine.name() + "-" + choice + ".png"), fullPage: true });
      if (choice === "setup") {
        assert.equal(await allow.count(), 0);
        await page.getByRole("button", { name: "Finish setup" }).click();
        await page.waitForURL(host + "/onboarding?oauth=1");
        const item = await page.evaluate(() => sessionStorage.getItem("polynet:setup-return-target"));
        assert.deepEqual(JSON.parse(item), { kind: "oauth", path: entry });
      } else if (choice === "verify") {
        assert.equal(await allow.count(), 0);
        await page.getByRole("alert").filter({ hasText: /Verify your email/ }).waitFor();
      } else {
        assert.equal(await allow.count(), 2);
        assert.deepEqual(approvals, []);
        const name = choice === "cancel" ? "Cancel" : narrow ? "Allow for 4 hours only" : "Allow for 30 days";
        await page.getByRole("button", { name, exact: true }).click();
        await page.getByText("Back on the Mac").waitFor();
      }
    }
    const accepted = ["long", "short"].includes(choice);
    assert.deepEqual(approvals, accepted ? [{ authSubject: user.id, codeChallenge: input.code_challenge, remember: !narrow }] : []);
    assert.deepEqual(redirects, accepted ? [{ code: "synthetic-code", state: input.state }] :
      choice === "cancel" ? [{ error: "access_denied", state: input.state }] : []);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(crashes, []);
    console.log(engine.name(), choice, "passed");
  } catch (error) {
    console.error(choice, await page.locator("body").innerText(), unexpected, crashes);
    throw error;
  } finally { await context.close(); }
}

try {
  for (const choice of ["long", "short", "cancel", "login", "invalid", "verify", "setup"]) await check(choice);
} finally { await browser.close(); }
