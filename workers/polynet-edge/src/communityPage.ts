import { readConvexCloudUrl } from "./bridge";
import type { EdgeEnv } from "./env";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CONVEX_QUERY_TIMEOUT_MS = 2_500;

interface CommunityLandingCommunity {
  slug?: string | null;
  name?: string | null;
  one_liner?: string | null;
  about?: string | null;
  banner_url?: string | null;
  avatar_url?: string | null;
}

export interface CommunityLandingPagePayload {
  ok?: boolean;
  listed?: boolean;
  community?: CommunityLandingCommunity | null;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function httpsUrl(value: unknown): string | null {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

async function readCommunity(
  slug: string,
  env: EdgeEnv,
): Promise<CommunityLandingPagePayload | null> {
  const convexUrl = readConvexCloudUrl(env);
  if (!convexUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONVEX_QUERY_TIMEOUT_MS);
  try {
    const response = await fetch(`${convexUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "communityLanding:getCommunityLandingPage",
        args: { communitySlug: slug },
        format: "json",
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      status?: string;
      value?: CommunityLandingPagePayload;
    };
    return payload?.status === "success" && payload.value?.ok ? payload.value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function withCommunityPreview(
  html: string,
  page: CommunityLandingPagePayload,
  pageUrl: string,
): string {
  const name = String(page.community?.name ?? "").trim().slice(0, 120);
  if (!name) return html;
  const description =
    String(page.community?.one_liner ?? page.community?.about ?? "")
      .trim()
      .slice(0, 300) || `Join ${name} on Polynet.`;
  const image = httpsUrl(page.community?.banner_url) || httpsUrl(page.community?.avatar_url);
  const title = `${name} · Polynet`;
  const set = (pattern: RegExp, replacement: string) => {
    html = html.replace(pattern, replacement);
  };
  set(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
  set(
    /<meta name="description" content="[^"]*"\s*\/?>/,
    `<meta name="description" content="${escapeHtml(description)}" />`,
  );
  set(
    /<meta property="og:title" content="[^"]*"\s*\/?>/,
    `<meta property="og:title" content="${escapeHtml(name)}" />`,
  );
  set(
    /<meta property="og:description" content="[^"]*"\s*\/?>/,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
  );
  set(
    /<meta property="og:url" content="[^"]*"\s*\/?>/,
    `<meta property="og:url" content="${escapeHtml(pageUrl)}" />`,
  );
  set(
    /<meta name="twitter:title" content="[^"]*"\s*\/?>/,
    `<meta name="twitter:title" content="${escapeHtml(name)}" />`,
  );
  set(
    /<meta name="twitter:description" content="[^"]*"\s*\/?>/,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
  );
  if (image) {
    set(
      /<meta property="og:image" content="[^"]*"\s*\/?>/,
      `<meta property="og:image" content="${escapeHtml(image)}" />`,
    );
    set(
      /<meta name="twitter:image" content="[^"]*"\s*\/?>/,
      `<meta name="twitter:image" content="${escapeHtml(image)}" />`,
    );
    set(/\s*<meta property="og:image:width" content="[^"]*"\s*\/?>/, "");
    set(/\s*<meta property="og:image:height" content="[^"]*"\s*\/?>/, "");
  }
  if (!page.listed) {
    set(/<\/head>/, `    <meta name="robots" content="noindex" />\n  </head>`);
  }
  return html;
}

export function isPolynetHost(host: string): boolean {
  const normalized = String(host ?? "").trim().toLowerCase();
  return (
    /^(?:[a-z0-9-]+\.)*polynet\.ai$/.test(normalized) ||
    /^[a-z0-9-]+\.vercel\.app$/.test(normalized) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev$/.test(normalized)
  );
}

export async function handleCommunityPage(
  request: Request,
  slugRaw: string,
  env: EdgeEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const host = (request.headers.get("host") || url.host || "").trim().toLowerCase();
  if (!isPolynetHost(host)) {
    return new Response(null, { status: 400 });
  }

  const slug = String(slugRaw ?? "").trim().toLowerCase();
  let html = "";
  try {
    const indexUrl = new URL("/index.html", url.origin);
    const indexResponse = env.ASSETS
      ? await env.ASSETS.fetch(new Request(indexUrl.toString(), { method: "GET" }))
      : await fetch(`https://${host}/index.html`);
    html = indexResponse.ok ? await indexResponse.text() : "";
  } catch {
    html = "";
  }

  if (!html) {
    return new Response("Polynet is busy. Try again in a moment.", {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
    });
  }

  if (SLUG_PATTERN.test(slug)) {
    const page = await readCommunity(slug, env);
    if (page) {
      const current = page.community?.slug;
      // A temporary, same-origin redirect preserves checkout, tier, attribution
      // and connected-app parameters, even if the owner later changes back.
      if (current && current !== slug && SLUG_PATTERN.test(current) && url.pathname.startsWith("/c/")) {
        return new Response(null, {
          status: 307,
          headers: { location: `/c/${current}${url.search}`, "cache-control": "no-store" },
        });
      }
      html = withCommunityPreview(html, page, `https://${host}/c/${slug}`);
    }
  }

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
