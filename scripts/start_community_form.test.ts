import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const root = createRequire(import.meta.url);
if (web.resolve("react") !== root.resolve("react")) vi.doMock(web.resolve("react"), () => React);

const { discoverPriceWord } = await import("../apps/web/src/v1/KitDiscover");
const { KitStartLaunch, startCardCommunity, startCommunityListingLine } = await import("../apps/web/src/v1/KitStartCommunity");

// The first two steps preview Discover. The final step shows the signed-out offer.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the preview says who can find it: unlisted, listed, or what listing still needs", () => {
  const full = { hasPicture: true, hasBanner: true, oneLiner: "Early climbers." };
  expect(startCommunityListingLine({ ...full, listed: false })).toBe("Unlisted: only people with your link can find it.");
  expect(startCommunityListingLine({ ...full, listed: true })).toBe("Ready for Discover once joining is available.");
  expect(startCommunityListingLine({ ...full, listed: true, hasBanner: false })).toBe("Add a banner to be listed. Until then it stays unlisted.");
  expect(startCommunityListingLine({ listed: true, hasPicture: false, hasBanner: false, oneLiner: " " })).toBe("Add a picture, a banner and a one-liner to be listed. Until then it stays unlisted.");
});

test("the preview reflects approval, instant join and paid access without a free fallback", () => {
  const facts = { entryPolicy: "approval" as const, slug: "kiln", name: "Kiln", oneLiner: "Potters.", avatarUrl: null, bannerUrl: null, hostName: "Maya", hostAvatarUrl: null };
  expect(discoverPriceWord(startCardCommunity({ ...facts, monthlyCents: null }))).toBe("Free · ask to join");
  expect(discoverPriceWord(startCardCommunity({ ...facts, entryPolicy: "open", monthlyCents: null }))).toBe("Free");
  expect(discoverPriceWord(startCardCommunity({ ...facts, entryPolicy: "paid_subscription", monthlyCents: null }))).toBe("Paid joining paused");
  expect(discoverPriceWord(startCardCommunity({ ...facts, entryPolicy: "paid_subscription", monthlyCents: 2900 }))).toBe("$29/month");
  expect(startCardCommunity({ ...facts, name: " ", oneLiner: "", monthlyCents: null })).toMatchObject({ name: "Your community", one_liner: "Who it's for, in one line." });
});

test("step 1 is the name, address and pictures; step 2 is the offer; the community is created on step 2", () => {
  const form = read("apps/web/src/v1/KitStartCommunity.tsx");
  const [first, second] = form.split("<h2 id={props.titleId}>What you're offering</h2>");
  expect(first).toContain("<span>Name</span>");
  expect(first).toContain("<span>Picture and banner <em>· optional</em></span>");
  // One bar on every step: back on the left, dots in the middle, forward on the right.
  expect(form).toContain('<Btn go disabled={!canGoOn} onClick={() => setStep(2)}>Next <Icon name="arrow" /></Btn>');
  expect(form).toContain('onClick={() => setStep(1)}><Icon name="back" /> Back</Btn>');
  expect(form).toContain("<Btn go disabled={!canGoOn || !priceOk} onClick={create}>");
  expect(form).toMatch(/startc-foot-back[\s\S]*?startc-dots[\s\S]*?startc-foot-go/);
  expect(first).not.toContain("Who it's for, in one line</span>");
  expect(first).toMatch(/editingAddress \|\| \(props\.slug\.length > 0 && !slugOk\)/);
  for (const field of ["<span>Who it's for, in one line</span>", "<span>What members get <em>· optional</em></span>", "<span>List it in Discover</span>"]) expect(second).toContain(field);
  expect(form).not.toContain("stashStartExtras");
  // Every step: three dots, and the same card Discover draws.
  expect(form).toContain("{[1, 2, 3].map((dot) => <i key={dot} className={cx(dot === props.step && \"on\")} />)}");
  expect(form).toContain("<DiscoverCard now={Date.now()} community={startCardCommunity(props.card)} />");
});

test("step 3 gives the invite link and the way in", () => {
  const form = read("apps/web/src/v1/KitStartCommunity.tsx");
  expect(form).toContain("<StartStepFrame step={3}");
  expect(form).toMatch(/forward=\{<Btn go disabled=\{props\.saving \|\| props\.opening\} onClick=\{props\.onOpen\}>/);
});

test("WebCreateCommunityModal draws KitStartCommunity directly inside the blocking setup modal", () => {
  const modal = read("apps/web/src/components/WebCreateCommunityModal.tsx");
  expect(modal).toMatch(/<WebBlockingSetupModal[\s\S]*?<KitStartCommunity/);
  expect(modal).not.toContain("Set up your community");
});

test("the dialog's Tab stops leave out anything inside an inert part", () => {
  const modal = readFileSync(new URL("../apps/web/src/components/WebBlockingSetupModal.tsx", import.meta.url), "utf8");
  expect(modal).toContain('.filter((element) => !element.closest("[inert]"))');
});

test("step 3 launch renders the AI harness logos, universal copy prompt button, and optional app connect toggle", () => {
  const html = renderToStaticMarkup(React.createElement(KitStartLaunch, {
    titleId: "launch-title",
    community: { slug: "sunrise-climbing", name: "Sunrise Climbing" },
    preview: null,
    saving: false,
    note: null,
    error: null,
    opening: false,
    copied: false,
    onCopy: () => {},
    onCopyAiSetup: () => {},
    appInstall: { copy: () => {}, state: "idle", help: "Setup before registration" },
    onConnectApp: () => {},
    onOpen: () => {},
  }));
  expect(html).toContain("AI and app setup");
  expect(html).toContain("Connect your AI");
  expect(html).toContain("Copy setup prompt");
  for (const harness of ["Claude", "ChatGPT", "Codex", "Cursor", "Grok", "OpenClaw", "Hermes"]) {
    expect(html).toContain(harness);
  }
  expect(html).toContain("Connect your product");
  expect(html).toContain("Setup before registration");
  expect(html).toContain("Copy app prompt");
  expect(html).toContain("Connect your app manually");
  expect(html.indexOf("Copy app prompt")).toBeLessThan(html.indexOf("Connect your app manually"));
  expect(html).toContain("Open community");

  // When an app is connected inline, both one-time secrets stay visible for copying.
  const connectedHtml = renderToStaticMarkup(React.createElement(KitStartLaunch, {
    titleId: "launch-title",
    community: { slug: "sunrise-climbing", name: "Sunrise Climbing" },
    preview: null,
    saving: false,
    note: null,
    error: null,
    opening: false,
    copied: false,
    onCopy: () => {},
    onCopyAiSetup: () => {},
    onConnectApp: () => {},
    connectedApp: {
      appId: "app_123",
      name: "Acme Studio",
      appUrl: "https://acme.example",
      secret: "psk_test_secret",
      webhookSigningSecret: "whsec_test_signing",
    },
    onCopyAppSecret: () => {},
    onCopyWebhookSecret: () => {},
    onCopyAppPrompt: () => {},
    onOpen: () => {},
  }));
  expect(connectedHtml).not.toContain("AI and app setup");
  expect(connectedHtml).toContain("psk_test_secret");
  expect(connectedHtml).toContain("whsec_test_signing");
  expect(connectedHtml).toContain("Webhook signing secret");
});

test.each([[false, false], [true, false], [true, true], [false, true]])("saving=%s, ready=%s controls invitation", (saving, shareReady) => {
  const html = renderToStaticMarkup(React.createElement(KitStartLaunch, {
    titleId: "launch", community: { slug: "kiln", name: "Kiln" },
    preview: shareReady ? {
      community: { slug: "kiln", name: "Kiln", one_liner: "Clay", about: "Throw pots", member_count: 1,
        avatar_url: null, banner_url: null, courses: [] },
      action: "Join for $29/month",
    } : null,
    saving, note: null, error: null, opening: false, copied: false, onCopy() {}, onOpen() {},
  }));
  for (const text of ["Your invite link", "https://www.polynet.ai/c/kiln", "Join for $29/month", "Throw pots"]) {
    expect(html.includes(text)).toBe(shareReady && !saving);
  }
});
