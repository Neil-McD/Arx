import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const root = createRequire(import.meta.url);
if (web.resolve("react") !== root.resolve("react")) vi.doMock(web.resolve("react"), () => React);
const { SignInChoices, MemberStart } = await import("../apps/web/src/components/WebCommunityLandingPage");
const { beginOAuthSignIn } = await import("../shared/authCore");

test("a verified member can resume software, lessons, group, sessions or billing without a second purchase", () => {
  const community = { slug: "harbor-run", name: "Harbor Run", member_count: 1, one_liner: null, about: null,
    avatar_url: null, banner_url: null, courses: [{ title: "First steps", module_id: "start", lessons: 3, summary: null }] };
  const page = { community, member_start: { plan: "Builder", pod_slug: "workshop" },
    return_app: { app_id: "registered", name: "Example app", url: "https://app.example.com/claim" } };
  const html = renderToStaticMarkup(React.createElement(MemberStart, { page }));
  expect(html).toContain("Welcome to Builder");
  expect(html).toContain("First steps");
  expect(Array.from(html.matchAll(/href="([^"]+)"/g), match => match[1])).toEqual([
    "https://app.example.com/claim", "/c/harbor-run/knowledge/start", "/c/harbor-run/pods/workshop",
    "/c/harbor-run/events", "/c/harbor-run/home", "/settings/billing",
  ]);
  const fallback = renderToStaticMarkup(React.createElement(MemberStart, { page: { community: { ...community, courses: [] } } }));
  expect(fallback).not.toContain("app.example.com");
  expect(fallback).toContain('href="/c/harbor-run/knowledge"');
  expect(fallback).toContain('href="/c/harbor-run/pods"');
});

test("the community's page offers both ways in, and each brings you back to finish joining", () => {
  const back = "/c/harbor-run?ref=invite&intent=join";
  const html = renderToStaticMarkup(React.createElement(SignInChoices, { returnTo: back })).replaceAll("&amp;", "&");
  const links = [...html.matchAll(/href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(([, href, inside]) => ({
    url: new URL(href, "https://www.polynet.ai"), label: inside.replace(/<svg.*<\/svg>/, ""),
  }));
  expect(links.map(({ label }) => label)).toEqual(["Continue with Google", "Continue with email"]);
  expect(links.map(({ url }) => [url.pathname, url.searchParams.get("returnTo"), url.searchParams.get("with")])).toEqual([
    ["/login", back, "google"], ["/login", back, "email"],
  ]);
});

test("the choice travels to the sign-in gateway, and no choice leaves it out", async () => {
  vi.stubGlobal("window", { location: { origin: "https://www.polynet.ai" } });
  try {
    const begin = async (method?: "google" | "email") => {
      const begun = await beginOAuthSignIn({ returnTo: "/c/harbor-run", method });
      if (!begun.ok) throw new Error(begun.error);
      return new URL(begun.authUrl, "https://www.polynet.ai").searchParams;
    };
    expect((await begin("google")).get("with")).toBe("google");
    expect((await begin()).has("with")).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
