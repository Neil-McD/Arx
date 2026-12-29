import { expect, test, vi } from "vitest";
import { handleCommunityPage, isPolynetHost, withCommunityPreview } from "../workers/polynet-edge/src/communityPage";
import { visitorAddress, visitorHash } from "../workers/polynet-edge/src/communityCheckout";

const INDEX = `<head>
    <title>Polynet · Communities that think</title>
    <meta name="description" content="Default." />
    <meta property="og:title" content="Polynet · Communities that think" />
    <meta property="og:description" content="Default." />
    <meta property="og:url" content="https://www.polynet.ai/" />
    <meta property="og:image" content="https://www.polynet.ai/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:title" content="Polynet · Communities that think" />
    <meta name="twitter:description" content="Default." />
    <meta name="twitter:image" content="https://www.polynet.ai/og-image.png" />
  </head>`;

test("a shared community link shows its name, one-liner and banner; unlisted ones ask not to be indexed", () => {
  const html = withCommunityPreview(
    INDEX,
    {
      listed: false,
      community: {
        name: "Sunrise <Club>",
        one_liner: 'Early "sessions".',
        banner_url: "https://cdn.example.com/b.jpg",
        avatar_url: null,
      },
    },
    "https://www.polynet.ai/c/sunrise",
  );
  expect(html).toContain("<title>Sunrise &lt;Club&gt; · Polynet</title>");
  expect(html).toContain('<meta property="og:title" content="Sunrise &lt;Club&gt;" />');
  expect(html).toContain('<meta property="og:description" content="Early &quot;sessions&quot;." />');
  expect(html).toContain('<meta property="og:image" content="https://cdn.example.com/b.jpg" />');
  expect(html).toContain('<meta property="og:url" content="https://www.polynet.ai/c/sunrise" />');
  expect(html).not.toContain("og:image:width");
  expect(html).toContain('<meta name="robots" content="noindex" />');
});

test("no https image keeps Polynet's card; a listed community stays indexable; only Polynet hosts", () => {
  const html = withCommunityPreview(
    INDEX,
    { listed: true, community: { name: "Bread Club", one_liner: null, banner_url: "http://x/y.jpg" } },
    "https://www.polynet.ai/c/bread",
  );
  expect(html).toContain('<meta property="og:image" content="https://www.polynet.ai/og-image.png" />');
  expect(html).toContain('content="Join Bread Club on Polynet."');
  expect(html).not.toContain("noindex");
  expect(isPolynetHost("www.polynet.ai")).toBe(true);
  expect(isPolynetHost("polynet-web-staging.polynet.workers.dev")).toBe(true);
  expect(isPolynetHost("evil.example.com")).toBe(false);
  expect(isPolynetHost("polynet.ai.evil.com")).toBe(false);
});

test("a signed-out checkout's visitor is a keyed hash of their address, never the address", async () => {
  expect(
    visitorAddress(
      new Headers({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" }),
    ),
  ).toBe("203.0.113.7");
  expect(
    visitorAddress(new Headers({ "x-forwarded-for": "198.51.100.1, 10.0.0.1" })),
  ).toBe("198.51.100.1");
  const hash = await visitorHash("203.0.113.7", "secret-a");
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(hash).not.toContain("203");
  expect(await visitorHash("203.0.113.7", "secret-b")).not.toBe(hash);
});

test("old invites preserve tier, app and return state and always fetch the current web shell", async () => {
  const env = {
    VITE_CONVEX_URL: "https://example.convex.cloud",
    ASSETS: { fetch: async () => new Response(INDEX) },
  } as Parameters<typeof handleCommunityPage>[2];
  const query = "?plan=pro&app=app_1&period=annual&session_id=cs_test_1&utm_source=hello%20world&join=1";
  const request = (slug: string) => handleCommunityPage(new Request("https://www.polynet.ai/c/" + slug + query), slug, env);
  vi.stubGlobal("fetch", async () => Response.json({ status: "success", value: {
    ok: true, listed: true, community: { slug: "new-club", name: "Latest Club" },
  } }));
  try {
    const redirect = await request("old-club");
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toBe("/c/new-club" + query);
    expect(redirect.headers.get("cache-control")).toBe("no-store");
    const page = await request("new-club");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain('content="https://www.polynet.ai/c/new-club"');
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const fallback = await request("old-club");
    expect(await fallback.text()).toBe(INDEX);
    expect(fallback.headers.get("location")).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
