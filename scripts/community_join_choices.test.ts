import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const root = createRequire(import.meta.url);
if (web.resolve("react") !== root.resolve("react")) vi.doMock(web.resolve("react"), () => React);
const { SignInChoices } = await import("../apps/web/src/components/WebCommunityLandingPage");
const { beginOAuthSignIn } = await import("../shared/authCore");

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
