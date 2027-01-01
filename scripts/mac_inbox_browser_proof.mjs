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
const desktop = { ...input, client_id: "app_0123456789abcdef0123", scope: "member:read" };
const user = { id: "fixture", email: "sam@example.com" };
const session = { user, access_token: "fixture", expires_at: Math.floor(Date.now()/1000) + 3600 };
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const browser = await engine.launch();

async function check(choice, channel, start = false) {
  const label = channel?.name ?? (start ? "first-" + choice : choice);
  const narrow = choice === "short";
  const params = channel ? { ...desktop,
    ...(channel.members ? { desktop_members: "1" } : {}),
    ...(channel.media ? { desktop_media: "1" } : {}),
    ...(channel.prompt ? { desktop_read_sync: "1" } : {}),
    ...(channel.posting ? { scope: "member:read member:write", desktop_posting: "1" } : {}),
  } : start ? { ...input, start: "1" } : input;
  const entry = "/oauth/authorize?" + new URLSearchParams(params);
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
      else if (channel && path === "connectedApps:getConnectedAppAuthorizeContext") value = {
        ok: true, redirect_uri: callback, client_kind: "public", session_ttl_seconds: 14400, desktop_ttl_seconds: 2592000,
        can_join_inline: false, already_approved: false, scopes: args[0].scope.split(" "),
        app: { app_id: desktop.client_id, name: "PolyNet for Mac", app_url: null }, community: { slug: "run", name: "Run Club" },
        user: { email: user.email, email_verified: true, display_name: "Sam Synthetic", is_blocked: false, setup_required: choice === "setup" },
        access: { allowed: true, tier: null, grants: [] },
      };
      else if (channel && path === "connectedApps:approveConnectedAppAuthorization") {
        approvals.push(args[0]);
        value = { code: "synthetic-code", redirect_uri: callback };
      }
      else if (!channel && path === "macInbox:getMacInboxConsent") value = {
        name: "Sam Synthetic", email: user.email, email_verified: choice !== "verify", setup_required: choice === "setup",
      };
      else if (!channel && path === "macInbox:approveMacInbox") {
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
    const suffix = channel?.media ? "&desktop_media=1" : channel?.members ? "&desktop_members=1" : channel ? "&desktop_read_sync=1" : start ? "&start=1" : "&scope=member";
    await page.goto(host + entry + (choice === "invalid" ? suffix : ""), { waitUntil: "commit" });
    const allow = page.getByRole("button", { name: /Allow for/ });
    if (choice === "login") {
      await page.waitForURL(url => url.pathname === "/login");
      assert.equal(new URL(page.url()).searchParams.get("returnTo"), entry);
    } else if (choice === "invalid") {
      if (channel) await page.getByText(/Sign-in link isn.t valid/).waitFor();
      else await page.getByText("This link isn’t valid").waitFor();
      assert.equal(await allow.count(), 0);
    } else {
      if (channel) {
        await page.getByText(channel.posting ? "Read, post and reply on this Mac" : "Read-only access on this Mac", { exact: true }).waitFor();
        assert.equal(await page.getByText(/member directory of Run Club/).count(), channel.members ? 1 : 0);
        assert.equal(await page.getByText(/open files attached to posts and replies/).count(), channel.media ? 1 : 0);
        assert.equal(await page.getByText(/add files and reactions as you/).count(), channel.media && channel.posting ? 1 : 0);
        const box = page.getByRole("checkbox", { name: "Sync what you’ve read on this Mac" });
        assert.equal(await box.count(), channel.prompt ? 1 : 0);
        if (channel.prompt) {
          assert.equal(await box.isChecked(), true);
          if (!channel.sync) {
            await box.focus();
            await page.keyboard.press("Space");
            assert.equal(await box.isChecked(), false);
          }
        }
      } else {
        await page.getByText(user.email, { exact: true }).waitFor();
        assert.equal(await page.getByText(/Send the first message/).count(), start ? 1 : 0);
      }
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (channel && choice === "long") {
        const short = page.getByRole("button", { name: "Allow for 4 hours only" });
        assert(await short.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), "Both durations should be visible on a laptop");
        assert(await page.getByRole("button", { name: "Cancel", exact: true }).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight),
          "Cancel should be visible beside both choices on a laptop");
      }
      if (process.env.MAC_INBOX_SHOTS && ["long", "short"].includes(choice))
        await page.screenshot({ path: join(process.env.MAC_INBOX_SHOTS, engine.name() + "-" + label + ".png"), fullPage: true });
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
        const name = choice === "cancel" ? "Cancel" : choice === "short" ? "Allow for 4 hours only" : "Allow for 30 days";
        await page.getByRole("button", { name, exact: true }).click();
        await page.getByText("Back on the Mac").waitFor();
      }
    }
    const accepted = ["long", "short"].includes(choice);
    if (channel && accepted) {
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].desktopReadSync, channel.sync || undefined);
      assert.equal(approvals[0].desktopMembers, channel.members || undefined);
      assert.equal(approvals[0].desktopMedia, channel.media || undefined);
      assert.equal(approvals[0].desktopPosting, channel.posting || undefined);
      assert.equal(approvals[0].desktopRenewal, choice === "long" || undefined);
      assert.equal(approvals[0].scope, params.scope);
      assert.equal(approvals[0].codeChallenge, params.code_challenge);
    } else assert.deepEqual(approvals, accepted ? [{ authSubject: user.id, codeChallenge: input.code_challenge, remember: !narrow, ...(start ? { start: true } : {}) }] : []);
    assert.deepEqual(redirects, accepted ? [{ code: "synthetic-code", state: input.state }] :
      choice === "cancel" ? [{ error: "access_denied", state: input.state }] : []);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(crashes, []);
    console.log(engine.name(), label, "passed");
  } catch (error) {
    console.error(choice, await page.locator("body").innerText(), unexpected, crashes);
    throw error;
  } finally { await context.close(); }
}

try {
  for (const choice of ["long", "short", "cancel", "login", "invalid", "verify", "setup"]) await check(choice);
  for (const posting of [false, true]) {
    for (const sync of [false, true]) {
      await check(sync ? "long" : "short", { name: [posting ? "posting" : "read", sync ? "sync" : "local"].join("-"), posting, prompt: true, sync });
    }
  }
  await check("long", { name: "legacy" });
  for (const choice of ["long", "short", "cancel", "login", "invalid", "verify", "setup"]) await check(choice, null, true);
  for (const choice of ["long", "short", "cancel", "login", "invalid", "setup"]) {
    await check(choice, { name: "members-" + choice, members: true, posting: true, prompt: true, sync: choice === "long" });
  }
  await check("long", { name: "members-read-only", members: true });
  await check("short", { name: "members-posting", posting: true, members: true });
  // Everything a Mac can ask for, on one screen.
  for (const choice of ["long", "short", "cancel", "login", "invalid", "setup"]) {
    await check(choice, { name: "media-" + choice, media: true, members: true, posting: true, prompt: true, sync: choice === "long" });
  }
  await check("long", { name: "media-read-only", media: true });
  for (const choice of ["login", "invalid", "cancel", "setup"]) await check(choice, { name: "channel-" + choice, prompt: true });
} finally { await browser.close(); }
