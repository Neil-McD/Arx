import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const root = createRequire(import.meta.url);
if (web.resolve("react") !== root.resolve("react")) vi.doMock(web.resolve("react"), () => React);
vi.mock("../apps/web/src/posthogAnalytics", () => ({ captureProductAnalyticsEvent: () => undefined }));
vi.mock("../shared/cloudDiscoverGateway", () => ({ listCloudDiscoverCommunities: async () => [] }));
const { ConversionLanding, LANDING_OFFER_LINE, LANDING_PLANS, movedToPricing } = await import("../apps/web/src/components/polynetLanding/ConversionLanding");
const { PricingPage, COMPARE } = await import("../apps/web/src/components/polynetLanding/PricingPage");
const { resolvePublicEntryRoute } = await import("../shared/publicEntryRoute");
const { POLYNET_FOUNDER_TIER_CATALOG } = await import("../shared/founderPlan");
const { formatAiCredits } = await import("../shared/agentRoiSummary");

test("the landing page's prices are the ones checkout charges", () => {
  const guide = POLYNET_FOUNDER_TIER_CATALOG.guide;
  const chief = POLYNET_FOUNDER_TIER_CATALOG.chief_of_staff;
  expect(LANDING_PLANS.map((plan) => [plan.name, plan.price])).toEqual([
    ["Free", "$0"],
    ["Guide", `$${guide.monthlyPriceBaseUnits / 100}`],
    ["Chief of Staff", `$${chief.monthlyPriceBaseUnits / 100}`],
  ]);
  expect(LANDING_PLANS[1].ai).toContain(`${formatAiCredits(guide.includedCostMicros, { unit: false })} AI credits`);
  expect(LANDING_PLANS[2].ai).toContain(`${formatAiCredits(chief.includedCostMicros, { unit: false })} AI credits`);
  expect(LANDING_OFFER_LINE).toBe("Free to build · Guide $20/mo · Chief of Staff $100/mo");
  // Chief of Staff is the one plan lit up.
  expect(LANDING_PLANS.filter((plan) => plan.lit).map((plan) => plan.name)).toEqual(["Chief of Staff"]);
});

test("the page sells the product in plain words, with one door in", () => {
  const html = renderToStaticMarkup(React.createElement(ConversionLanding, { onJoin: () => undefined })).replace(/&#x27;/g, "'");
  const copy = html.replace(/<[^>]*>/g," ").replace(/\s+/g," ");
  for (const heading of ["Own your community.", "Run it with your AI.", "Choose what your community remembers.",
    "Share a link. Get paid.", "Who needs you this morning?", "Start free. Upgrade as you grow.", "Compare plans"]) {
    expect(copy).toContain(heading);
  }
  expect(html).toContain("Recommended");
  // A founder can look around a real community before signing up.
  expect(html).toContain('href="/c/polynet"');
  expect(html).toContain("See it live");
  // The hero's second way in: set Polynet up from your own AI, with the AIs it works with under it.
  expect(html).toContain("Copy AI setup prompt");
  expect(html).toMatch(/aria-label="Works with Claude, ChatGPT, Codex, Cursor/);
  // Retired or untrue things never appear.
  expect(html.replace(/Polynet/g, "")).not.toMatch(/Coming soon|\bCLI\b|\bSDK\b|RSVP|\bMCP\b|zero-AI|trained on|Most popular|Get started/);
  // Every button into the product is the same door.
  expect(html.match(/Start a community/g)?.length).toBeGreaterThanOrEqual(4);
});

const pricingHtml = () =>
  renderToStaticMarkup(React.createElement(PricingPage, { onJoin: () => undefined })).replace(/&#x27;/g, "'");
const pricingIds = new Set([...pricingHtml().matchAll(/ id="([^"]+)"/g)].map((match) => match[1]));

test("every link on the page goes somewhere that exists", () => {
  const html = renderToStaticMarkup(React.createElement(ConversionLanding, { onJoin: () => undefined }));
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]));
  const hrefs = [...new Set([...html.matchAll(/ href="([^"]+)"/g)].map((match) => match[1]))];
  const pages = new Set(["/", "/ai", "/discover", "/pricing", "/login", "/terms", "/privacy", "/c/polynet", "/ownership", "/developers", "/developers#access", "/docs", "/lab", "https://github.com/Neil-McD/Arx"]);
  for (const href of hrefs) {
    if (href.startsWith("mailto:")) continue;
    if (href.startsWith("/#")) expect(ids.has(href.slice(2)), href).toBe(true);
    else if (href.startsWith("/pricing#")) expect(pricingIds.has(href.slice("/pricing#".length)), href).toBe(true);
    else expect(pages.has(href), href).toBe(true);
  }
  // The three things the AI does each have a place to land on.
  for (const id of ["guide", "brain", "chief-of-staff"]) expect(ids.has(id), id).toBe(true);
  // The site's frame: Product menu and ownership link, the statement with its figures, a full footer.
  expect(html).toContain('aria-controls="product-menu"');
  expect(html).toContain('href="/ownership"');
  expect(html).toContain("Communities that think.");
  for (const label of ["It learns", "It answers", "You decide"]) expect(html).toContain(label);
  expect(html).toContain("Operated by EXECUTIVEINTELLIGENCE LLC.");
});

test("the pricing page has the plans, what every plan includes, a full comparison and the questions", () => {
  const html = pricingHtml();
  for (const label of ["Start free", "Start with Guide", "Start with Chief of Staff", "Recommended"]) expect(html).toContain(label);
  for (const id of ["pricing-title", "included", "compare", "questions"]) expect(pricingIds.has(id), id).toBe(true);
  expect(html).toContain('<h1 id="pricing-title">Unlimited members. <em>From $0.</em></h1>');
  // Every row of the table has one cell per plan.
  for (const group of COMPARE) for (const row of group.rows) expect(row.cells, row.name).toHaveLength(LANDING_PLANS.length);
  const guide = POLYNET_FOUNDER_TIER_CATALOG.guide;
  const chief = POLYNET_FOUNDER_TIER_CATALOG.chief_of_staff;
  const rows = COMPARE.flatMap((group) => group.rows);
  expect(rows.find((row) => row.name === "AI credits included each month")!.cells)
    .toEqual([
      false,
      formatAiCredits(guide.includedCostMicros, { unit: false }),
      formatAiCredits(chief.includedCostMicros, { unit: false }),
    ]);
  expect(rows.find((row) => row.name === "Members board")!.cells).toEqual([true, true, true]);
  expect(rows.find((row) => row.name === "AI follow-ups & highlights on the Members board")!.cells).toEqual([false, false, true]);
  // Only Chief of Staff has the proactive work and Call Intelligence.
  expect(rows.find((row) => row.name === "Daily morning brief for you")!.cells).toEqual([false, false, true]);
  expect(rows.find((row) => row.name === "Built-in video calls (community and pods)")!.cells).toEqual([
    false,
    "Up to 25 people",
    "Up to 100 people",
  ]);
  expect(rows.find((row) => row.name === "Monthly call minutes included")!.cells).toEqual([
    false,
    "5,000 / mo",
    "25,000 / mo",
  ]);
  expect(rows.find((row) => row.name === "Automatic video replays and call chat saved to Knowledge")!.cells).toEqual([
    false,
    true,
    true,
  ]);
  expect(
    rows.find((row) => row.name === "Call Intelligence: automatic transcripts, recaps, decisions and action items")!.cells,
  ).toEqual([false, false, true]);
  expect(html).toContain("Do I still need Zoom or a call-recording tool?");
  expect(html).toContain("How far do AI credits go?");
  expect(html.replace(/Polynet/g, "")).not.toMatch(/Coming soon|RSVP|trained on|Most popular|unlimited AI/i);
});

test("old home page links to pricing and questions open the pricing page", () => {
  expect(movedToPricing("#pricing")).toBe("/pricing");
  expect(movedToPricing("#pricing-title")).toBe("/pricing");
  expect(movedToPricing("#questions")).toBe("/pricing#questions");
  expect(movedToPricing("#included")).toBe("/pricing#included");
  expect(movedToPricing("#guide")).toBeNull();
  expect(movedToPricing("")).toBeNull();
  expect(resolvePublicEntryRoute({ pathname: "/pricing" })).toEqual({ kind: "pricing" });
  expect(resolvePublicEntryRoute({ pathname: "/pricing/" })).toEqual({ kind: "pricing" });
  expect(resolvePublicEntryRoute({ pathname: "/pricing/extra" })).toBeNull();
});

test("on a phone one Menu button holds every top-bar link", () => {
  const html = renderToStaticMarkup(React.createElement(ConversionLanding, { onJoin: () => undefined }));
  expect(html).toContain('aria-controls="phone-menu"');
  expect(html).toContain('aria-label="Open menu"');
});

test.each(["developers","ownership","lab"])("public information route /%s respects pending auth and payment callbacks", (page) => {
  const pathname = "/"+page;
  expect(resolvePublicEntryRoute({pathname})).toEqual({kind:"information",page});
  expect(resolvePublicEntryRoute({pathname,hasRecentAuthFlowPending:true})).toBeNull();
  expect(resolvePublicEntryRoute({pathname,search:"?checkout=ok"})).toBeNull();
  expect(resolvePublicEntryRoute({pathname:pathname+"/other"})).toBeNull();
});
