import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Exercise the real HTML before React or its chunk recovery code has loaded.
// No checkout, account, external request or live deployment is needed.
export async function proveCommunityEntryRecovery(browser, indexFile) {
  const html = (await readFile(indexFile, "utf8")).replace("/src/main.tsx", "/assets/index-fixture.js");
  const origin = "https://invitation.invalid";
  const results = [];
  for (const [name, path, failures, noHistory] of [
    ["retired entry script recovers once with checkout and app intact", "/c/morning-club?checkout=chk_fixture&app=app_fixture&utm_source=hello%20club#about", 1],
    ["persistent failure offers manual retry without looping", "/c/swimmers?plan=pro&period=annual&intent=join", 2],
    ["manual retry still works when the browser blocks history changes", "/c/limited", 1, true],
    ["non-community routes keep their own loading behavior", "/login", 1],
  ]) {
    const page = await browser.newPage({ viewport: { width: 360, height: 760 } });
    page.setDefaultTimeout(4500);
    const documents = [];
    let scripts = 0;
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    if (noHistory) await page.addInitScript(() => {
      history.replaceState = () => { throw new Error("History unavailable"); };
      localStorage.setItem("polynet.public-theme", "dark");
    });
    await page.route("**/*", route => {
      const request = route.request();
      if (request.resourceType() === "document") {
        documents.push(request.url());
        return route.fulfill({ contentType: "text/html", body: html });
      }
      if (request.resourceType() === "script" && request.url().startsWith(origin + "/assets/index-")) {
        if (++scripts <= failures) return route.fulfill({ status: 404, body: "" });
        return route.fulfill({ contentType: "text/javascript", body: 'document.getElementById("root").textContent = "Welcome";' });
      }
      return route.fulfill({ status: 404, body: "" });
    });
    try {
      await page.goto(origin + path, { waitUntil: "commit" });
      if (path === "/login") {
        await page.waitForLoadState("load");
        assert.equal(scripts, 1);
        assert.equal(await page.getByRole("alert").count(), 0);
      } else {
        if (failures === 2 || noHistory) {
          const retry = page.getByRole("button", { name: "Reload page" });
          await retry.waitFor();
          assert.equal(scripts, failures);
          assert.equal(await page.getByRole("alert").isVisible(), true);
          // The initial CSS can leave the document dark below a short body.
          // Recovery must paint the whole phone, even without app styles.
          const background = noHistory ? "rgb(15, 16, 17)" : "rgb(255, 255, 255)";
          assert.deepEqual(await page.evaluate(() => [document.documentElement, document.body]
            .map(node => getComputedStyle(node).backgroundColor)), [background, background]);
          await retry.click();
        }
        await page.getByText("Welcome", { exact: true }).waitFor();
        assert.equal(scripts, failures + 1);
        assert.equal(await page.getByRole("alert").count(), 0);
      }
      assert.equal(page.url(), origin + path);
      assert.deepEqual(documents, Array(scripts).fill((origin + path).split("#")[0]));
      assert.deepEqual(errors, []);
      results.push({ name: "initial load · " + name });
    } finally {
      await page.close();
    }
  }
  return results;
}
